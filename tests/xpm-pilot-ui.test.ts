import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PilotData, PilotEntry } from '../server/xpm-groups/types';
import XpmPilot, {
  PilotClients,
  PilotEntryForm,
  PilotRecorder,
  PilotLedger,
  PilotResults,
  PilotSharing,
} from '../src/XpmPilot';
import {
  editableMinutes,
  elapsed,
  manualProblem,
  pilotGroups,
  pilotOptions,
  pilotTeamCsv,
  pilotView,
  requestPilot,
  suggestedStart,
} from '../src/xpm-pilot';
import { groupCsv, groupTotals } from '../src/xpm-groups-report';

const selected = { uuid: 'a', name: 'River Estate', active: true };
const member = {
  ...selected,
  time: { localId: 'a', entryCount: 1, billableMs: 1_800_000, nonBillableMs: 0 },
};
const other = { uuid: 'b', name: 'Bank House', active: true, time: null };
const start = Date.parse('2026-12-17T09:00:00+10:00');
const entry: PilotEntry = {
  id: 'first',
  clientUuid: 'a',
  startAt: start,
  endAt: start + 1_800_000,
  billable: true,
  note: 'Pilot meeting',
};
const data: PilotData = {
  from: '2026-12-01',
  to: '2026-12-17',
  connectionRevision: 4,
  directoryRevision: 7,
  revision: 21,
  syncedAt: start,
  selected: [selected],
  entries: [entry],
  groups: [
    {
      uuid: 'g1',
      name: 'Family trust',
      clients: [member, other, { uuid: 'inactive', name: 'Hidden', active: false, time: null }],
    },
    {
      uuid: 'g2',
      name: 'Business',
      clients: [member, { uuid: 'legacy', name: 'Previous', time: null }],
    },
    { uuid: 'g3', name: 'Other', clients: [other] },
  ],
};
const controls = { data, disabled: false, change: async () => null };
const team = [
  { staffId: 'self-id', name: 'Taylor', self: true, clients: [member] },
  {
    staffId: 'peer-id',
    name: 'Morgan',
    self: false,
    clients: [
      { uuid: 'a', time: { localId: 'a', entryCount: 2, billableMs: 0, nonBillableMs: 900_000 } },
      { uuid: 'b', time: { localId: 'b', entryCount: 1, billableMs: 3_600_000, nonBillableMs: 0 } },
    ],
  },
];
const shared: PilotData = { ...data, team };
afterEach(() => vi.unstubAllGlobals());

describe('shared pilot hours', () => {
  it('labels preview hours, keeps the ledger separate and never offers an export for examples', () => {
    const empty: PilotData = {
      ...data,
      selected: [],
      entries: [],
      team: team.map((person) => ({ ...person, clients: [] })),
    };
    const render = (view: PilotData, sampleDay?: string, initialSample = true) =>
      renderToStaticMarkup(
        createElement(PilotResults, {
          ...controls,
          data: view,
          update: () => undefined,
          sampleDay,
          initialSample,
        }),
      );
    const example = render(empty, data.to);
    for (const text of [
      'Sample report',
      'Hide sample hours',
      'All hours are examples',
      '2 sample entries',
      '1h 30m',
      '2h 00m',
      '3h 30m',
      '2h 45m',
      '0h 45m',
      'My entries (0)',
    ])
      expect(example).toContain(text);
    expect(example).not.toContain('Download staff CSV');
    expect(render(empty)).not.toContain('Sample report');
    expect(render(empty, data.to, false)).toContain('Show sample hours');
    expect(render(empty, data.to, false)).not.toContain('3h 30m');
    expect(render(empty, '2026-12-18')).toContain('outside this report');
    const mixed = render(
      { ...data, team: empty.team!.map((p) => (p.self ? team[0] : p)) },
      data.to,
    );
    expect(mixed).toContain('Your saved hours appear alongside sample hours for Morgan');
    expect(mixed).toContain('1 completed entry');
    expect(mixed).toContain('2h 30m');
    expect(mixed).not.toContain('Download staff CSV');
    expect(mixed).not.toContain(entry.note);
    const saved = render(shared, data.to);
    expect(saved).not.toContain('Sample report');
    expect(saved).toContain('Download staff CSV');
  });

  it('shows staff totals and counts each client once across all memberships', () => {
    const original = structuredClone(shared);
    const report = pilotView(shared);
    expect(report.options.map((c) => c.uuid)).toEqual(['b', 'a']);
    expect(report.people?.map((p) => p.total)).toMatchObject([
      { entryCount: 1, billableMs: 1_800_000, nonBillableMs: 0 },
      { entryCount: 3, billableMs: 3_600_000, nonBillableMs: 900_000 },
    ]);
    expect(groupTotals(report.visible)).toMatchObject({
      members: 2,
      memberships: 4,
      time: { entryCount: 4, billableMs: 5_400_000, nonBillableMs: 900_000 },
    });
    expect(shared).toEqual(original);
    const html = renderToStaticMarkup(
      createElement(PilotResults, { ...controls, data: shared, update: () => undefined }),
    );
    for (const text of [
      'Hours by staff member',
      'Taylor (you)',
      'Morgan',
      '3 completed entries',
      'Combined hours',
      '1h 45m',
      'My entries (1)',
      'Report client',
      'All staff',
      'Bank House',
      'Download staff CSV',
    ])
      expect(html).toContain(text);
    expect(html).not.toContain(entry.note);
    const disclosure = renderToStaticMarkup(createElement(PilotSharing, shared));
    expect(disclosure).toContain('Morgan');
    expect(disclosure).toContain('Only you can see your notes');
    expect(disclosure).toContain('Refresh pilot');
    expect(renderToStaticMarkup(createElement(PilotSharing, data))).toBe('');
  });

  it('filters by group, client and staff without borrowing personal time and retains zero rows', () => {
    const group = pilotView(shared, 'g2');
    expect(group.options.map((c) => c.uuid)).toEqual(['a']);
    expect(groupTotals(group.visible).time).toEqual({
      entryCount: 3,
      billableMs: 1_800_000,
      nonBillableMs: 900_000,
    });
    const peer = pilotView(shared, 'g1', 'a', 'peer-id');
    expect(peer.people).toHaveLength(1);
    expect(groupTotals(peer.visible)).toMatchObject({
      members: 1,
      time: { entryCount: 2, billableMs: 0, nonBillableMs: 900_000 },
    });
    const oneClient = pilotView(shared, '', 'b');
    expect(oneClient.people?.map((p) => p.total.entryCount)).toEqual([0, 1]);
    expect(groupTotals(oneClient.visible)).toMatchObject({
      members: 1,
      memberships: 2,
      time: { entryCount: 1, billableMs: 3_600_000 },
    });
    expect(pilotView(shared, 'g3', 'a').clientId).toBe('');
  });

  it('works before the current user selects a client or records their own time', () => {
    const view = {
      ...shared,
      selected: [],
      entries: [],
      team: [{ ...team[0], clients: [] }, team[1]],
    };
    const html = renderToStaticMarkup(
      createElement(PilotResults, { ...controls, data: view, update: () => undefined }),
    );
    expect(html).toContain('My entries (0)');
    expect(html).toContain('0 completed entries');
    expect(html).toContain('1h 15m');
    expect(html).toContain('Bank House');
    expect(html).not.toContain('no longer belong');
    const empty = renderToStaticMarkup(
      createElement(PilotResults, {
        ...controls,
        data: { ...view, team: team.map((p) => ({ ...p, clients: [] })) },
        update: () => undefined,
      }),
    );
    expect(empty.match(/0 completed entries/g)).toHaveLength(2);
    expect(empty).not.toContain('Download staff CSV');
  });

  it('exports one row per staff and client using the visible filters and no personal notes or staff IDs', () => {
    const report = pilotView(shared);
    const csv = pilotTeamCsv(report.people!, shared);
    expect(csv.trim().split('\r\n')).toHaveLength(5);
    expect(csv).toContain(
      '"Taylor","River Estate","a","Business · Family trust","2026-12-01","2026-12-17","1","0.5000000","0.5000000","0.0000000"',
    );
    expect(csv).toContain(
      '"Morgan","River Estate","a","Business · Family trust","2026-12-01","2026-12-17","2","0.2500000","0.0000000","0.2500000"',
    );
    expect(csv).not.toContain(entry.note);
    expect(csv).not.toContain('peer-id');
    const filtered = pilotTeamCsv(pilotView(shared, 'g1', 'b', 'peer-id').people!, shared);
    expect(filtered.trim().split('\r\n')).toHaveLength(2);
    expect(filtered).toContain('"Morgan","Bank House","b","Family trust"');
    expect(filtered).not.toContain('Taylor');
    expect(filtered).not.toContain('River Estate');
  });

  it('neutralises formulas in staff, group and client names and quotes embedded delimiters', () => {
    const view = {
      ...shared,
      team: [{ ...team[0], name: '\t=1+1' }],
      groups: [{ uuid: 'g', name: '  +Group', clients: [{ ...member, name: '@x,"y"' }] }],
    };
    const csv = pilotTeamCsv(pilotView(view).people!, view);
    expect(csv).toContain(`"'\t=1+1","'@x,""y""","a","'  +Group"`);
  });
});

describe('editing private pilot entries', () => {
  it('allows changing a manual entry without ignoring any other overlap', () => {
    expect(editableMinutes(entry)).toBe(30);
    expect(manualProblem([entry], '2026-12-17T09:00', 20, entry.id)).toBe('');
    expect(
      manualProblem(
        [entry, { ...entry, id: 'second', startAt: start + 1_800_000, endAt: null }],
        '2026-12-17T09:00',
        31,
        entry.id,
      ),
    ).toContain('overlaps');
    const editor = renderToStaticMarkup(
      createElement(PilotEntryForm, { ...controls, editing: { entry, close: () => undefined } }),
    );
    for (const value of ['2026-12-17', '09:00', '30', entry.note])
      expect(editor).toContain(`value="${value}"`);
    expect(editor).toContain('Save changes');
    expect(editor).not.toContain('overlaps');
    expect(editor).not.toContain('Start pilot timer');
  });
  it('restricts timers to annotations and hides edit controls while running', () => {
    const timer = { ...entry, source: 'timer' as const };
    expect(editableMinutes(timer)).toBeNull();
    expect(editableMinutes({ ...entry, startAt: start + 1 })).toBeNull();
    expect(editableMinutes({ ...entry, endAt: start + 1_799_999 })).toBeNull();
    const editor = renderToStaticMarkup(
      createElement(PilotEntryForm, {
        ...controls,
        editing: { entry: timer, close: () => undefined },
      }),
    );
    expect(editor).toContain('exact time');
    expect(editor).toContain(entry.note);
    expect(editor).toContain('Billable');
    expect(editor).not.toContain('Minutes');
    expect(editor).not.toContain('type="time"');
    expect(renderToStaticMarkup(createElement(PilotLedger, controls))).toContain(
      'Edit River Estate',
    );
    const running = renderToStaticMarkup(
      createElement(PilotLedger, {
        ...controls,
        data: { ...data, entries: [{ ...timer, endAt: null }] },
      }),
    );
    expect(running).not.toContain('Edit River Estate');
  });
});

describe('isolated pilot requests', () => {
  it('confines reads and mutations to the pilot endpoint with the exact current revisions', async () => {
    const fetcher = vi.fn(async (_path: string, _init: RequestInit) => Response.json(data));
    vi.stubGlobal('fetch', fetcher);
    await requestPilot(data);
    await requestPilot(data, {
      current: data,
      action: { action: 'select', clientUuid: 'b' },
      csrf: 'synthetic',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [path, options] of fetcher.mock.calls) {
      expect(path).toBe('/api/xpm-groups/pilot?from=2026-12-01&to=2026-12-17');
      expect(options).toMatchObject({
        redirect: 'error',
        cache: 'no-store',
        credentials: 'same-origin',
      });
    }
    expect(fetcher.mock.calls[0][1].body).toBeUndefined();
    const sent = fetcher.mock.calls[1][1];
    expect(sent.method).toBe('POST');
    expect(new Headers(sent.headers).get('x-csrf-token')).toBe('synthetic');
    expect(JSON.parse(String(sent.body))).toEqual({
      action: 'select',
      clientUuid: 'b',
      expectedRevision: 21,
      expectedConnectionRevision: 4,
      expectedDirectoryRevision: 7,
    });
  });

  it('rejects missing CSRF and never retries an uncertain write', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('disconnected'));
    vi.stubGlobal('fetch', fetcher);
    const action = { action: 'delete', entryId: 'first' } as const;
    expect(() => requestPilot(data, { current: data, action, csrf: '' })).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(requestPilot(data, { current: data, action, csrf: 'csrf' })).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe('pilot time and reporting', () => {
  it('offers only active members and deduplicates across groups without hiding group names', () => {
    const options = pilotOptions(data.groups, '', '');
    expect(options.map((o) => o.uuid)).toEqual(['b', 'a']);
    expect(options[1].groups).toEqual(['Family trust', 'Business']);
    expect(pilotOptions(data.groups, '', ' FAMily ')).toHaveLength(2);
    expect(pilotOptions(data.groups, 'g2', 'BANK')).toHaveLength(0);
    expect(pilotOptions(data.groups, 'g1', 'river')).toHaveLength(1);
    const picker = renderToStaticMarkup(createElement(PilotClients, controls));
    expect(picker).toContain('1 of 10 selected');
    expect(picker).not.toContain('Hidden');
    expect(picker).not.toContain('Remove River Estate');
  });
  it('retains names for unavailable clients without offering them for new time', () => {
    const view = {
      ...controls,
      data: { ...data, selected: [{ ...selected, active: false }], groups: [] },
    };
    expect(renderToStaticMarkup(createElement(PilotClients, view))).toContain(
      'Outside active groups',
    );
    expect(renderToStaticMarkup(createElement(PilotRecorder, view))).toContain(
      'Select an active client first',
    );
    expect(renderToStaticMarkup(createElement(PilotLedger, view))).toContain('River Estate');
    expect(
      renderToStaticMarkup(createElement(PilotResults, { ...view, update: () => undefined })),
    ).toContain('no longer belongs');
  });
  it('interprets manual start times in Brisbane and rejects overlaps across clients', () => {
    expect(suggestedStart([entry], '2026-12-17')).toBe('2026-12-17T09:30');
    expect(manualProblem([entry], '2026-12-17T08:30', 30)).toBe('');
    expect(manualProblem([entry], '2026-12-17T09:30', 10)).toBe('');
    expect(manualProblem([entry], '2026-12-17T08:30', 31)).toContain('overlaps');
    expect(manualProblem([entry], '2026-12-17T09:29', 5)).toContain('overlaps');
    expect(manualProblem([], '2026-02-29T10:00', 5)).toContain('valid');
    for (const minutes of [0, 1.5, 1441])
      expect(manualProblem([], '2026-12-17T09:00', minutes)).toContain('minutes');
  });
  it('shows billability, manual duration and the actual running timer without ordinary timesheet actions', () => {
    const root = renderToStaticMarkup(createElement(XpmPilot, { csrf: 'synthetic' }));
    expect(root).toContain('Nothing is sent to Xero');
    const form = renderToStaticMarkup(createElement(PilotRecorder, controls));
    expect(form).toContain('Save pilot entry');
    expect(form).toContain('Billable');
    const timer = renderToStaticMarkup(
      createElement(PilotRecorder, {
        ...controls,
        data: { ...data, entries: [{ ...entry, endAt: null }] },
      }),
    );
    expect(timer).toContain('Stop and save pilot time');
    expect(timer).not.toContain('Save pilot entry');
    expect(elapsed(5300)).toBe('00:00:05');
    expect(elapsed(91_222_000)).toBe('25:20:22');
    const ledger = renderToStaticMarkup(createElement(PilotLedger, controls));
    expect(ledger).toContain('00:30:00');
    expect(ledger).toContain('Pilot meeting');
  });
  it('includes selected members only and counts shared time once in totals and CSV', () => {
    const groups = pilotGroups(data);
    expect(groups.map((g) => g.name)).toEqual(['Business', 'Family trust']);
    expect(groupTotals(groups)).toMatchObject({
      memberships: 2,
      members: 1,
      time: { entryCount: 1, billableMs: 1_800_000 },
    });
    const html = renderToStaticMarkup(
      createElement(PilotResults, { ...controls, update: () => undefined }),
    );
    expect(html).toContain('Pilot group report');
    expect(html).toContain('River Estate');
    expect(html).not.toContain('Bank House');
    expect(html).not.toContain('linked');
    const csv = groupCsv(groups, data, true);
    expect(csv).toContain('Pilot only');
    expect(csv).not.toContain('Timekeeper link');
    expect(csv.match(/"0\.5000+"/g)).toHaveLength(2);
  });
});
