import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PilotData, PilotEntry } from '../server/xpm-groups/types';
import XpmPilot, { PilotClients, PilotRecorder, PilotLedger, PilotResults } from '../src/XpmPilot';
import {
  elapsed,
  manualProblem,
  pilotGroups,
  pilotOptions,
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
afterEach(() => vi.unstubAllGlobals());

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
