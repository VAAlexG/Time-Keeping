import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ClientGroup, GroupReport } from '../server/xpm-groups/types';
import XpmGroups, {
  GroupDirectory,
  GroupHours,
  GroupStaffHours,
  MembershipFilter,
} from '../src/XpmGroups';
import {
  autoSyncDue,
  groupCsv,
  groupTotals,
  matchingGroups,
  membershipScope,
  monthToDate,
  rangeError,
  staffCsv,
  staffReport,
} from '../src/xpm-groups-report';

const shared = {
  uuid: 'shared',
  name: 'River Café',
  time: { localId: 'linked', entryCount: 3, billableMs: 3_600_000, nonBillableMs: 900_000 },
};
const unlinked = { uuid: 'new', name: 'Northside and Co', time: null };
const groups: ClientGroup[] = [
  { uuid: 'g1', name: 'North Family', clients: [shared, unlinked] },
  { uuid: 'g2', name: 'Holdings', clients: [shared] },
  { uuid: 'g3', name: 'Other', clients: [] },
];
const range = { from: '2026-12-01', to: '2026-12-17' };

describe('Regular staff reports', () => {
  const first = {
    name: 'Taylor',
    staffId: 'internal-first',
    clients: [{ uuid: shared.uuid, time: { ...shared.time, entryCount: 1, nonBillableMs: 0 } }],
  };
  const second = {
    name: '=Morgan',
    staffId: 'internal-second',
    clients: [{ uuid: shared.uuid, time: { ...shared.time, entryCount: 2, billableMs: 0 } }],
  };
  const staff = [first, second];

  it('counts overlapping groups once and exports only matching staff and clients', () => {
    const snapshot = structuredClone(groups);
    const view = staffReport(groups, staff);
    expect(view.options).toHaveLength(2);
    expect(view.people.map((p) => p.total)).toMatchObject([
      { entryCount: 1, billableMs: 3600000, nonBillableMs: 0 },
      { entryCount: 2, billableMs: 0, nonBillableMs: 900000 },
    ]);
    expect(view.people[0].rows[0].groups).toEqual(['North Family', 'Holdings']);
    const csv = staffCsv(view.people, range);
    expect(csv.trim().split('\n')).toHaveLength(3);
    expect(csv).toContain("'=Morgan");
    expect(csv).not.toContain('internal-');
    const html = renderToStaticMarkup(
      createElement(GroupStaffHours, { people: view.people, range, disabled: false }),
    );
    for (const label of ['Hours by staff member', 'Taylor', '=Morgan', 'Download staff CSV'])
      expect(html).toContain(label);
    expect(html).not.toContain('Pilot');
    const one = staffReport(groups, staff, second.staffId, shared.uuid);
    expect(groupTotals(one.visible)).toMatchObject({
      members: 1,
      memberships: 2,
      time: { entryCount: 2, billableMs: 0, nonBillableMs: 900000 },
    });
    expect(staffCsv(one.people, range)).not.toContain('Taylor');
    expect(groupCsv(one.visible, range, false, one.selected?.name)).toContain("'=Morgan");
    expect(groups).toEqual(snapshot);
  });
  it('preserves unlinked status, zeros and membership scope when selecting one person', () => {
    const zero = { uuid: 'quiet', name: 'Quiet', time: { ...shared.time, localId: 'quiet' } };
    const subset = [{ ...groups[0], clients: [unlinked, zero] }];
    const view = staffReport(subset, staff, first.staffId);
    expect(view.visible[0].clients[0].time).toBeNull();
    expect(view.visible[0].clients[1].time).toEqual({
      localId: 'quiet',
      entryCount: 0,
      billableMs: 0,
      nonBillableMs: 0,
    });
    expect(view.people[0].rows).toEqual([]);
    expect(staffCsv(view.people, range)).not.toContain(shared.name);
    expect(staffReport(subset, staff).people).toEqual([]);
  });
});

describe('XPM group directory', () => {
  it('names pilot hours explicitly and shows the seconds from a short pilot timer', () => {
    const sample = [
      {
        ...groups[0],
        clients: [
          {
            ...shared,
            time: { ...shared.time, entryCount: 1, billableMs: 7000, nonBillableMs: 0 },
          },
        ],
      },
    ];
    const pilot = renderToStaticMarkup(createElement(GroupHours, { groups: sample, pilot: true }));
    expect(pilot).toContain('0h 00m 07s');
    expect(pilot).toContain('1 pilot client');
    expect(pilot).not.toContain('linked');
    expect(groupCsv(sample, range, true)).toContain('Pilot only');
    expect(groupCsv(sample, range, true)).toContain('0.0019444');
    expect(groupCsv(sample, range)).not.toContain('Pilot');
  });
  it('offers sync only to administrators, even before the first sync', () => {
    const render = (isAdmin: boolean) =>
      renderToStaticMarkup(createElement(XpmGroups, { csrf: 'csrf', isAdmin }));
    expect(render(true)).toContain('Sync groups from Xero');
    expect(render(false)).not.toContain('Sync groups from Xero');
  });

  it('only refreshes an existing connected snapshot on admin open after 24 hours', () => {
    const now = Date.UTC(2026, 11, 17);
    const syncedAt = now - 86_400_000;
    const data: GroupReport = {
      ...range,
      groups,
      revision: 4,
      enabled: true,
      connectionRevision: 2,
      syncedAt,
    };
    expect(autoSyncDue(data, true, now)).toBe(true);
    expect(autoSyncDue(data, true, now - 1)).toBe(false);
    expect(autoSyncDue(data, false, now)).toBe(false);
    expect(autoSyncDue({ ...data, syncedAt: null }, true, now)).toBe(false);
    expect(autoSyncDue({ ...data, enabled: false }, true, now)).toBe(false);
    expect(autoSyncDue({ ...data, connectionRevision: null }, true, now)).toBe(false);
  });

  it('searches by group or client name, preserving whole groups and all member names', () => {
    expect(matchingGroups(groups, '', ' north   FAM')).toEqual([groups[0]]);
    expect(matchingGroups(groups, '', 'CAFE\u0301')).toEqual(groups.slice(0, 2));
    expect(matchingGroups(groups, 'g2', 'River')).toEqual([groups[1]]);
    expect(matchingGroups(groups, 'g2', 'Northside')).toEqual([]);
    const html = renderToStaticMarkup(
      createElement(GroupDirectory, { groups, search: 'northSIDE', viewTime: () => undefined }),
    );
    expect(html).toContain(`<mark>${unlinked.name}</mark>`);
    expect(html).toContain('Unlinked');
    expect(html).toContain('No members in this group.');
  });
});

describe('active clients across the directory, reports and CSV', () => {
  const extra = { ...shared, active: false };
  const source = [
    { ...groups[0], clients: [extra, { ...unlinked, active: true }] },
    { ...groups[1], clients: [extra] },
    groups[2],
  ];

  it('shows active clients by default and preserves both filtered-empty and genuinely empty groups', () => {
    const scope = membershipScope(source);
    expect(scope).toMatchObject({ unchecked: false, outsideClients: 1, outsideMemberships: 2 });
    expect(scope.groups.map((g) => g.clients.length)).toEqual([1, 0, 0]);
    expect(matchingGroups(scope.groups, '', shared.name)).toHaveLength(0);
    expect(groupTotals(scope.groups)).toEqual({
      memberships: 1,
      members: 1,
      linked: 0,
      time: null,
    });
    const rendered = renderToStaticMarkup(
      createElement(MembershipFilter, {
        scope,
        includeOutside: false,
        isAdmin: true,
        onChange: () => undefined,
      }),
    );
    expect(rendered).toContain('Active clients only');
    expect(rendered).toContain('1 client outside Xero’s active list');
    expect(rendered).toContain('2 memberships hidden');
    const directory = renderToStaticMarkup(
      createElement(GroupDirectory, { groups: scope.groups, viewTime: () => undefined }),
    );
    expect(directory).toContain('No active clients in this group.');
    expect(directory).toContain('No members in this group.');
    expect(directory).not.toContain(shared.name);
    const csv = groupCsv(scope.groups, range);
    expect(csv).not.toContain(shared.name);
    expect(csv).toContain('"Active","Unlinked"');
    expect(csv).toContain('"No active clients"');
    expect(csv).toContain('"Empty group"');
  });

  it('can include additional clients and labels them in all views without duplicating their hours', () => {
    const included = membershipScope(source, true).groups;
    expect(matchingGroups(included, '', shared.name)).toHaveLength(2);
    expect(groupTotals(included)).toMatchObject({
      members: 2,
      memberships: 3,
      linked: 1,
      time: { entryCount: 3 },
    });
    const hours = renderToStaticMarkup(createElement(GroupHours, { groups: included }));
    const directory = renderToStaticMarkup(
      createElement(GroupDirectory, { groups: included, viewTime: () => undefined }),
    );
    for (const html of [hours, directory]) {
      expect(html).toContain('Outside Xero’s active list');
      expect(html).toContain(shared.name);
    }
    const csv = groupCsv(included, range);
    expect(csv.match(/"Outside active list"/g)).toHaveLength(2);
    expect(csv.match(/"1.2500"/g)).toHaveLength(1);
  });

  it('retains members from older snapshots until activity can be verified', () => {
    const scope = membershipScope(groups);
    expect(scope.unchecked).toBe(true);
    expect(groupTotals(scope.groups)).toEqual(groupTotals(groups));
    const rendered = renderToStaticMarkup(
      createElement(MembershipFilter, {
        scope,
        includeOutside: false,
        isAdmin: true,
        onChange: () => undefined,
      }),
    );
    expect(rendered).toContain('Sync to check active membership.');
    expect(rendered).not.toContain('Active clients only');
    expect(groupCsv(scope.groups, range)).toContain('"Not checked"');
  });
});

describe('completed time in current client groups', () => {
  it('counts a member in both groups and counts their time only once overall', () => {
    const { time, ...totals } = groupTotals(groups);
    expect(totals).toEqual({ linked: 1, members: 2, memberships: 3 });
    expect(time).toEqual({ entryCount: 3, billableMs: 3_600_000, nonBillableMs: 900_000 });
    for (const group of groups.slice(0, 2)) expect(groupTotals([group]).time).toEqual(time);
    const html = renderToStaticMarkup(createElement(GroupHours, { groups }));
    expect(html).toContain('1h 15m');
    expect(html).toContain('0h 15m');
    expect(html).toContain('count once');
  });

  it('distinguishes unavailable time before linking from linked clients with zero hours', () => {
    const subset = [{ ...groups[0], clients: [unlinked] }];
    expect(groupTotals(subset).time).toBeNull();
    const html = renderToStaticMarkup(createElement(GroupHours, { groups: subset }));
    expect(html).toContain('No clients in this selection are linked');
    expect(html).not.toContain('0h 00m');
    expect(
      groupTotals([
        {
          ...groups[0],
          clients: [
            { ...shared, time: { localId: 'l', entryCount: 0, billableMs: 0, nonBillableMs: 0 } },
          ],
        },
      ]).time?.entryCount,
    ).toBe(0);
  });

  it('counts Brisbane dates inclusively and enforces the 366-day maximum', () => {
    expect(monthToDate(range.to)).toEqual(range);
    expect(rangeError({ from: '2024-01-01', to: '2024-12-31' })).toBe('');
    expect(rangeError({ from: '2024-01-01', to: '2025-01-01' })).toContain('366');
    expect(rangeError({ from: range.to, to: range.from })).toBeTruthy();
    expect(rangeError({ from: '', to: range.to })).toBeTruthy();
    expect(rangeError({ from: '2026-02-29', to: range.to })).toBeTruthy();
  });

  it('exports every membership, empty groups and safe spreadsheet cells without duplicate hours', () => {
    const lines = groupCsv(groups, range).trimEnd().split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain('"3","1.2500","1.0000","0.2500"');
    expect(lines[2]).toContain('"Unlinked",""');
    expect(lines[3]).toContain('"Linked","North Family"');
    expect(lines[3]).toMatch(/,"","","",""$/);
    expect(lines[4]).toContain('"Empty group"');
    const scoped = groupCsv([groups[1]], range);
    expect(scoped).toContain('"Linked","Holdings"');
    expect(scoped).toContain('"1.2500"');
    for (const prefix of ['+', '-', '@', '=', '  =', '\u200B=', '＝']) {
      const escaped = groupCsv([{ ...groups[0], name: prefix + '1' }], range);
      expect(escaped).toContain(`"'${prefix}1"`);
    }
    const unsafe = groupCsv(
      [{ uuid: 'g', name: ' =1+2', clients: [{ ...unlinked, name: '\t@name,"data"' }] }],
      range,
    );
    expect(unsafe).toContain(`"' =1+2"`);
    expect(unsafe).toContain(`"'\t@name,""data"""`);
  });
});
