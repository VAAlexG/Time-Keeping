import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { pilotReport } from '../server/xpm-groups/pilot-report';
import { groupReport } from '../server/xpm-groups/report';
import type { ClientGroup, PilotEntry } from '../server/xpm-groups/types';
import { groupTotals } from '../src/xpm-groups-report';

const day = { from: '2026-12-16', to: '2026-12-16' };
const start = Date.parse('2026-12-15T14:00:00Z');
const end = Date.parse('2026-12-16T14:00:00Z');
const existing = { localId: 'existing', entryCount: 50, billableMs: 50000, nonBillableMs: 300 };
const shared = { uuid: 'shared', name: 'Same name', active: true, time: existing };
const groups: ClientGroup[] = [
  {
    uuid: 'a',
    name: 'First',
    clients: [shared, { uuid: 'outside', name: 'Same name', active: true, time: existing }],
  },
  {
    uuid: 'b',
    name: 'Second',
    clients: [shared, { uuid: 'zero', name: 'Other', active: false, time: null }],
  },
  { uuid: 'c', name: 'Empty', clients: [] },
];
const selected = ['shared', 'zero'];
function entry(
  id: string,
  clientUuid: string,
  startAt: number,
  endAt: number | null,
  billable: boolean,
): PilotEntry {
  return { id, clientUuid, startAt, endAt, billable, note: 'Private pilot note' };
}
const entries = [
  entry('before', 'shared', start - 1000, start, true),
  entry('morning', 'shared', start - 500, start + 1234, true),
  entry('daytime', 'shared', start + 5000, start + 6000, true),
  entry('evening', 'shared', end - 6500, end + 500, false),
  entry('after', 'shared', end, end + 1000, false),
  entry('unselected', 'outside', start + 7000, start + 13000, true),
  entry('running', 'zero', start + 3000, null, false),
];

describe('XPM pilot group report', () => {
  it('replaces existing time only in the returned report and preserves empty and overlapping groups', () => {
    const original = structuredClone({ groups, entries });
    const report = pilotReport(groups, [...selected, 'shared'], entries, day);
    const time = { localId: 'shared', entryCount: 3, billableMs: 2234, nonBillableMs: 6500 };
    expect(report).toEqual([
      {
        ...groups[0],
        clients: [
          { ...shared, time },
          { ...groups[0].clients[1], time: null },
        ],
      },
      {
        ...groups[1],
        clients: [
          { ...shared, time },
          {
            ...groups[1].clients[1],
            time: { localId: 'zero', entryCount: 0, billableMs: 0, nonBillableMs: 0 },
          },
        ],
      },
      groups[2],
    ]);
    expect(groupTotals(report)).toEqual({
      memberships: 4,
      members: 3,
      linked: 2,
      time: { entryCount: 3, billableMs: 2234, nonBillableMs: 6500 },
    });
    expect({ groups, entries }).toEqual(original);
  });

  it('returns no time when the pilot selection is empty', () => {
    const report = pilotReport(groups, [], entries, day);
    expect(groupTotals(report)).toEqual({ memberships: 4, members: 3, linked: 0, time: null });
  });

  it('matches the D1 report for identical synthetic entries on single and multi-day ranges', async () => {
    const sql = (query: string) => env.DB.prepare(query);
    const fixtures = [...entries, entry('spanning', 'zero', start - 1000, end + 2000, false)];
    await env.DB.batch([
      sql("INSERT INTO projects(id,name,name_key,created_at) VALUES('p','Test','test',1)"),
      sql(`INSERT INTO clients(id,external_id,source,name,created_at,updated_at,synced_at)
           VALUES('shared','a','fyi','Same name',1,1,1),('zero','b','fyi','Other',1,1,1),
                 ('outside','c','fyi','Same name',1,1,1)`),
      sql(`INSERT INTO xpm_catalogue_runs
             (id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at,completed_at,snapshot_sha256)
           VALUES('run','tenant','connection',1,0,'applied','admin',1,2,'hash')`),
      sql(`INSERT INTO xpm_catalogue_client_links
             (tenant_id,client_uuid,client_id,created_by,created_at,last_seen_run_id,last_seen_at)
           SELECT 'tenant',id,id,'admin',1,'run',1 FROM clients`),
      ...fixtures.map((item) =>
        sql(`INSERT INTO time_entries
           (id,project_id,client_id,start_at,end_at,active_guard,work_type,billable,created_at,updated_at)
           VALUES(?,'p',?,?,?,?,'client',?,1,1)`).bind(
          item.id,
          item.clientUuid,
          item.startAt,
          item.endAt,
          item.endAt === null ? 1 : null,
          Number(item.billable),
        ),
      ),
    ]);
    for (const range of [
      day,
      { from: '2026-12-15', to: '2026-12-17' },
      { from: '2026-12-18', to: '2026-12-18' },
    ]) {
      const expected = await groupReport(env.DB, {
        tenantId: 'tenant',
        clientUuids: selected,
        ...range,
      });
      const pilot = pilotReport(groups, selected, fixtures, range);
      for (const client of pilot.flatMap((group) => group.clients))
        expect(client.time).toEqual(expected.get(client.uuid) ?? null);
    }
  });

  it('accepts 366 days inclusive', () => {
    expect(pilotReport([], [], [], { from: '2024-01-01', to: '2024-12-31' })).toEqual([]);
  });

  it.each([
    ['2026-02-29', '2026-03-01'],
    ['2026-12-16', '2026-12-16T00:00:00Z'],
    ['2026-12-17', '2026-12-16'],
    ['2024-01-01', '2025-01-01'],
  ])('validates %s to %s before inspecting any selection', (from, to) => {
    expect(() => pilotReport([], [], [], { from, to })).toThrowError(
      expect.objectContaining({ code: 'GROUP_DATE_RANGE', status: 400 }),
    );
  });
});
