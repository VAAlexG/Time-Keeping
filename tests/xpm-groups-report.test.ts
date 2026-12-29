import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { groupReport, groupReportWithStaff } from '../server/xpm-groups/report';

const tenantId = 'tenant-a';
const member = '10000000-0000-4000-8000-000000000001';
const noTime = '10000000-0000-4000-8000-000000000002';
const unlinked = '10000000-0000-4000-8000-000000000003';
const day = { from: '2026-12-16', to: '2026-12-16' };
const start = Date.parse('2026-12-15T14:00:00Z');
const end = Date.parse('2026-12-16T14:00:00Z');
const sql = (query: string) => env.DB.prepare(query);

function entry(
  client: string,
  from: number,
  to: number | null,
  billable: number,
  workType = 'client',
  draft: string | null = null,
  userId: string | null = 'employee',
) {
  return sql(
    `INSERT INTO time_entries
      (id,project_id,user_id,client_id,start_at,end_at,active_guard,work_type,billable,
       created_at,updated_at,segment_root_id,original_start_at,original_end_at,amendment_window_id)
     VALUES(?1,'project',?9,?2,?3,?4,?5,?6,?7,1,1,?1,?3,?4,?8)`,
  ).bind(
    crypto.randomUUID(),
    client,
    from,
    to,
    to === null ? 1 : null,
    workType,
    billable,
    draft,
    userId,
  );
}

beforeAll(async () => {
  await env.DB.batch([
    sql(`INSERT INTO projects(id,name,name_key,created_at) VALUES('project','Test','test',1)`),
    sql(`INSERT INTO users(id,access_subject,email,display_name,role,created_at,updated_at,last_seen_at)
         VALUES('employee','employee','employee@example.test','Test','employee',1,1,1),
               ('admin','admin','admin@example.test','Admin','admin',1,1,1)`),
    sql(`INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
         VALUES('inactive','a','fyi','Same name',0,1,1,1),
               ('empty','b','fyi','No time',1,1,1,1),
               ('foreign','c','fyi','Same name',1,1,1,1),
               ('lookalike',?,'xero','Same name',1,1,1,1)`).bind(
      `xpm:${tenantId}:client:${unlinked}`,
    ),
    sql(`INSERT INTO xpm_catalogue_runs
           (id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at,completed_at,snapshot_sha256)
         VALUES('a','tenant-a','connection-a',1,0,'applied','admin',1,2,'hash'),
               ('b','tenant-b','connection-b',1,0,'applied','admin',1,2,'hash')`),
    sql(`INSERT INTO xpm_catalogue_client_links
           (tenant_id,client_uuid,client_id,created_by,created_at,last_seen_run_id,last_seen_at)
         VALUES('tenant-a',?1,'inactive','admin',1,'a',1),
               ('tenant-a',?2,'empty','admin',1,'a',1),
               ('tenant-b',?1,'foreign','admin',1,'b',1)`).bind(member, noTime),
    entry('inactive', start - 1000, start, 1),
    entry('inactive', start - 500, start + 1234, 1),
    entry('inactive', start + 3000, start + 4000, 1),
    entry('inactive', end - 6500, end + 1500, 0),
    entry('inactive', end, end + 1000, 0),
    entry('empty', start + 5000, start + 10000, 0, 'internal'),
    entry('empty', start + 15000, null, 1),
    entry('lookalike', start, start + 5000, 1),
    entry('foreign', start - 500, end + 500, 1),
    sql(`INSERT INTO close_periods(id,coverage_from,cutoff_at,kind,status,created_at,updated_at)
         VALUES('period',?,?,'scheduled','closed',1,1)`).bind(start - 86400000, start - 2000),
    sql(`INSERT INTO report_versions
           (id,close_period_id,version,snapshot_json,snapshot_sha256,entry_count,total_ms,source_revision,
            correction_reason,created_by_user_id,created_at)
         VALUES('report','period',1,'{}','hash',0,0,0,'','admin',1)`),
    sql(`INSERT INTO close_amendment_windows
           (id,close_period_id,user_id,status,reason,opened_by_user_id,opened_at,created_at,updated_at)
         VALUES('window','period','employee','open','Late time','admin',1,1,1)`),
    entry('empty', start - 60000, start - 30000, 1, 'client', 'window'),
  ]);
});

describe('XPM group time report', () => {
  it('clips to Brisbane midnights and counts overlapping group members once, including inactive links', async () => {
    const clientUuids = [
      member,
      ...Array.from({ length: 346 }, () => crypto.randomUUID()),
      member,
      unlinked,
    ];
    const result = await groupReport(env.DB, { tenantId, clientUuids, ...day });
    expect(Object.fromEntries(result)).toEqual({
      [member]: { localId: 'inactive', entryCount: 3, billableMs: 2234, nonBillableMs: 6500 },
    });
  });

  it('includes both boundary dates and preserves separate entries with equal durations', async () => {
    const result = await groupReport(env.DB, {
      tenantId,
      clientUuids: [member, noTime],
      from: '2026-12-15',
      to: '2026-12-17',
    });
    expect(Object.fromEntries(result)).toEqual({
      [member]: { localId: 'inactive', entryCount: 5, billableMs: 3734, nonBillableMs: 9000 },
      [noTime]: { localId: 'empty', entryCount: 0, billableMs: 0, nonBillableMs: 0 },
    });
  });

  it('scopes the same member UUID to the selected tenant and clips an entry spanning the whole period', async () => {
    const result = await groupReport(env.DB, {
      tenantId: 'tenant-b',
      clientUuids: [member, noTime],
      ...day,
    });
    expect(Object.fromEntries(result)).toEqual({
      [member]: { localId: 'foreign', entryCount: 1, billableMs: 86400000, nonBillableMs: 0 },
    });
  });

  it('excludes running, internal and draft time, and does not infer links from names or external IDs', async () => {
    const result = await groupReport(env.DB, {
      tenantId,
      clientUuids: [noTime, unlinked],
      from: '2026-12-15',
      to: day.to,
    });
    expect(Object.fromEntries(result)).toEqual({
      [noTime]: { localId: 'empty', entryCount: 0, billableMs: 0, nonBillableMs: 0 },
    });
  });

  it('retains unattributed and inactive time and keeps staff rows consistent with the clipped combined hours', async () => {
    const midnight = Date.parse('2027-01-03T00:00:00+10:00');
    const range = {
      from: '2027-01-03',
      to: '2027-01-03',
      tenantId,
      clientUuids: [member, member, noTime, unlinked],
    };
    await env.DB.batch([
      entry('inactive', midnight - 60000, midnight + 60000, 1),
      entry('inactive', midnight, midnight + 360000, 0, 'client', null, 'admin'),
      entry('inactive', midnight, midnight + 120000, 1, 'client', null, null),
      entry('empty', midnight + 120000, midnight + 180000, 0),
      entry('empty', midnight, midnight + 300000, 1, 'internal', null, 'admin'),
      entry('foreign', midnight, midnight + 300000, 1),
    ]);
    const { times, staff } = await groupReportWithStaff(env.DB, range);
    expect(staff.map((p) => p.name)).toEqual(['Admin', 'Test', 'Unattributed']);
    expect(new Set(staff.map((p) => p.staffId)).size).toBe(3);
    expect(staff[0].clients).toEqual([
      {
        uuid: member,
        time: { localId: 'inactive', entryCount: 1, billableMs: 0, nonBillableMs: 360000 },
      },
    ]);
    expect(staff[1].clients).toEqual([
      {
        uuid: member,
        time: { localId: 'inactive', entryCount: 1, billableMs: 60000, nonBillableMs: 0 },
      },
      {
        uuid: noTime,
        time: { localId: 'empty', entryCount: 1, billableMs: 0, nonBillableMs: 60000 },
      },
    ]);
    expect(staff[2].clients).toEqual([
      {
        uuid: member,
        time: { localId: 'inactive', entryCount: 1, billableMs: 120000, nonBillableMs: 0 },
      },
    ]);
    expect(Object.fromEntries(times)).toEqual({
      [member]: { localId: 'inactive', entryCount: 3, billableMs: 180000, nonBillableMs: 360000 },
      [noTime]: { localId: 'empty', entryCount: 1, billableMs: 0, nonBillableMs: 60000 },
    });
    const previous = await groupReportWithStaff(env.DB, {
      ...range,
      from: '2027-01-02',
      to: '2027-01-02',
    });
    expect(previous.staff).toEqual([{ ...staff[1], clients: [staff[1].clients[0]] }]);
  });

  it('does not include staff rows for absent or excluded work', async () => {
    const { staff, times } = await groupReportWithStaff(env.DB, {
      tenantId,
      clientUuids: [noTime, unlinked],
      from: '2026-12-15',
      to: day.to,
    });
    expect(staff).toEqual([]);
    expect(times.get(noTime)?.entryCount).toBe(0);
    expect(times.has(unlinked)).toBe(false);
  });

  it('separates identical display names and refuses oversized results instead of returning partial totals', async () => {
    const range = { tenantId, clientUuids: [member], from: '2027-02-01', to: '2027-02-01' };
    const from = Date.parse('2027-02-01T09:00:00+10:00');
    const users = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<501)
      INSERT INTO users(id,access_subject,email,display_name,role,created_at,updated_at,last_seen_at)
      SELECT 'staff'||i,'subject'||i,'private'||i||'@example.test','Same label','employee',1,1,1 FROM n`;
    const entries = (fromId: number, toId: number) =>
      sql(`INSERT INTO time_entries
      (id,project_id,user_id,client_id,start_at,end_at,work_type,billable,
       created_at,updated_at,segment_root_id,original_start_at,original_end_at)
      SELECT id,'project',id,'inactive',?1,?2,'client',1,1,1,id,?1,?2 FROM users
      WHERE id LIKE 'staff%' AND CAST(substr(id,6) AS INTEGER) BETWEEN ?3 AND ?4`).bind(
        from,
        from + 60_000,
        fromId,
        toId,
      );
    await env.DB.batch([sql(users), entries(1, 2)]);
    const { staff } = await groupReportWithStaff(env.DB, range);
    expect(staff).toHaveLength(2);
    expect(staff[0].name).not.toBe(staff[1].name);
    expect(staff[0].staffId).not.toBe(staff[1].staffId);
    expect(JSON.stringify(staff)).not.toContain('@');
    await entries(3, 501).run();
    await expect(groupReportWithStaff(env.DB, range)).rejects.toMatchObject({
      code: 'GROUP_REPORT_LIMIT',
      status: 400,
    });
  });

  it('accepts the full 366 days of a leap year', async () => {
    await expect(
      groupReport(env.DB, { tenantId, clientUuids: [], from: '2024-01-01', to: '2024-12-31' }),
    ).resolves.toEqual(new Map());
  });

  it.each([
    ['2026-02-29', '2026-03-01'],
    ['2026-03-01', '2026-03-01T00:00:00Z'],
    ['2026-3-1', '2026-03-02'],
    ['2026-12-16', '2026-12-15'],
    ['2024-01-01', '2025-01-01'],
  ])(
    'rejects invalid or out-of-range dates %s to %s even without any members',
    async (from, to) => {
      await expect(
        groupReport(env.DB, { tenantId, clientUuids: [], from, to }),
      ).rejects.toMatchObject({
        code: 'GROUP_DATE_RANGE',
        status: 400,
      });
    },
  );
});
