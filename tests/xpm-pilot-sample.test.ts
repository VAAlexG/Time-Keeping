import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PilotData, PilotStaff } from '../server/xpm-groups/types';
import { groupTotals } from '../src/xpm-groups-report';
import { pilotSample, pilotView } from '../src/xpm-pilot';

const day = '2026-12-28';
const minute = 60_000;
const a = { uuid: 'a', name: 'A', active: true, time: null };
const b = { ...a, uuid: 'b', name: 'B' };
const c = { ...a, uuid: 'c', name: 'C' };
const inactive = { ...a, uuid: 'old', active: false };
const unknown = { uuid: 'unknown', name: 'Unknown', time: null };
const self: PilotStaff = { staffId: 'me', name: 'Taylor', self: true, clients: [] };
const peer: PilotStaff = { staffId: 'other', name: 'Morgan', self: false, clients: [] };
const empty: PilotData = {
  from: day,
  to: day,
  connectionRevision: 2,
  directoryRevision: 1,
  revision: 0,
  syncedAt: 0,
  selected: [],
  entries: [],
  team: [self, peer],
  groups: [
    { uuid: 'single', name: 'First', clients: [inactive, unknown, c] },
    { uuid: 'pair', name: 'Second', clients: [a, b] },
    { uuid: 'shared', name: 'Third', clients: [a] },
  ],
};
const zero = { entryCount: 0, billableMs: 0, nonBillableMs: 0 };
const network = vi.fn(() => {
  throw Error('Sample preview must stay local');
});
beforeEach(() => {
  vi.stubGlobal('fetch', network);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

describe('report-only pilot samples', () => {
  it('previews both staff on a shared pair and counts a client once across groups', () => {
    const before = structuredClone(empty);
    const sample = pilotSample(empty, day)!;
    expect(sample).toMatchObject({
      inRange: true,
      includesSelf: true,
      data: { entries: [], selected: [], revision: 0 },
    });
    const report = pilotView(sample.data);
    expect(report.options.map((row) => row.uuid)).toEqual(['a', 'b']);
    expect(report.people?.map((p) => p.total)).toMatchObject([
      { entryCount: 2, billableMs: 75 * minute, nonBillableMs: 15 * minute },
      { entryCount: 2, billableMs: 90 * minute, nonBillableMs: 30 * minute },
    ]);
    expect(groupTotals(report.visible)).toMatchObject({
      members: 2,
      memberships: 3,
      time: {
        entryCount: 4,
        billableMs: 165 * minute,
        nonBillableMs: 45 * minute,
      },
    });
    const filtered = pilotView(sample.data, 'shared', 'a', peer.staffId);
    expect(filtered.people).toHaveLength(1);
    expect(groupTotals(filtered.visible).time?.entryCount).toBe(1);
    expect(empty).toEqual(before);
  });

  it('keeps one selected client and preserves the viewer’s saved hours including zero for the period', () => {
    const startAt = Date.parse(day + 'T10:00:00+10:00');
    for (const minutes of [0, 40]) {
      const time = {
        ...zero,
        localId: 'c',
        entryCount: minutes ? 1 : 0,
        billableMs: minutes * minute,
      };
      const start = startAt - (minutes ? 0 : 86400000);
      const source: PilotData = {
        ...empty,
        selected: [c],
        entries: [
          {
            id: 'own',
            clientUuid: 'c',
            startAt: start,
            endAt: start + 40 * minute,
            billable: true,
            note: 'Private',
          },
        ],
        team: [peer, { ...self, clients: [{ uuid: 'c', time }] }],
      };
      const before = structuredClone(source);
      const sample = pilotSample(source, day)!;
      expect(sample.includesSelf).toBe(false);
      const report = pilotView(sample.data);
      expect(report.options.map((row) => row.uuid)).toEqual(['c']);
      expect(report.people?.find((p) => p.self)?.total.billableMs).toBe(minutes * minute);
      expect(report.people?.find((p) => !p.self)?.total).toMatchObject({
        entryCount: 2,
        billableMs: 90 * minute,
        nonBillableMs: 30 * minute,
      });
      expect(source).toEqual(before);
    }
  });

  it('contributes no sample time outside the applied Brisbane dates', () => {
    for (const outside of ['2026-12-27', '2026-12-29']) {
      const sample = pilotSample(empty, outside)!;
      expect(sample.inRange).toBe(false);
      expect(pilotView(sample.data).people?.map((p) => p.total)).toMatchObject([zero, zero]);
    }
  });

  it('requires two distinct roles, an untouched peer and active members', () => {
    const busy = { ...peer, clients: [{ uuid: 'a', time: { ...zero, localId: 'a' } }] };
    for (const team of [
      undefined,
      [self],
      [self, self],
      [peer, peer],
      [peer, self, peer],
      [self, busy],
    ]) {
      expect(pilotSample({ ...empty, team }, day)).toBeUndefined();
    }
    const groups = [{ uuid: 'group', name: 'Group', clients: [inactive, unknown] }];
    expect(pilotSample({ ...empty, groups }, day)).toBeUndefined();
  });
});
