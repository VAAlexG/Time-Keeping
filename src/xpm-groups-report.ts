import type { ClientGroup, GroupReport } from '../server/xpm-groups/types';
import { todayBrisbane } from './format';

export type GroupRange = Pick<GroupReport, 'from' | 'to'>;

export function monthToDate(today = todayBrisbane()): GroupRange {
  return { from: `${today.slice(0, 8)}01`, to: today };
}

export function rangeError({ from, to }: GroupRange) {
  if (
    ![from, to].every(
      (date) =>
        /^\d{4}-\d\d-\d\d$/.test(date) &&
        Number.isFinite(Date.parse(date)) &&
        new Date(date).toISOString().slice(0, 10) === date,
    )
  )
    return 'Choose a valid start and end date.';
  if (from > to) return 'The end date must be on or after the start date.';
  if (Date.parse(to) - Date.parse(from) >= 366 * 86_400_000)
    return 'Choose up to 366 days, including the start and end dates.';
  return '';
}

export function autoSyncDue(report: GroupReport, isAdmin: boolean, now = Date.now()) {
  return (
    isAdmin &&
    report.enabled &&
    report.connectionRevision !== null &&
    report.syncedAt !== null &&
    now - report.syncedAt >= 86_400_000
  );
}

export type DirectoryGroup = ClientGroup & { hiddenMembers?: number };

// Filter before searching or totalling so the directory, report and CSV share one scope.
// Older snapshots have no activity flag. Keep those members visible until the next sync.
export function membershipScope(source: ClientGroup[], includeOutside = false) {
  const outside = new Set<string>();
  let outsideMemberships = 0;
  let unchecked = false;
  const groups: DirectoryGroup[] = source.map((group) => {
    const clients = group.clients.filter((client) => {
      if (client.active === undefined) unchecked = true;
      if (client.active !== false) return true;
      outside.add(client.uuid);
      outsideMemberships++;
      return includeOutside;
    });
    return { ...group, clients, hiddenMembers: group.clients.length - clients.length };
  });
  return { groups, unchecked, outsideClients: outside.size, outsideMemberships };
}

const normalize = (text: string) => text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

export function matchesName(name: string, search: string) {
  return !!search.trim() && normalize(name).includes(normalize(search));
}

export function matchingGroups(groups: DirectoryGroup[], groupId: string, search: string) {
  return groups.filter(
    (group) =>
      (!groupId || group.uuid === groupId) &&
      (!search.trim() ||
        matchesName(group.name, search) ||
        group.clients.some((client) => matchesName(client.name, search))),
  );
}

// Group subtotals include every member. A cross-group summary counts each local client only once.
export function groupTotals(groups: ClientGroup[]) {
  const members = new Set<string>();
  const linked = new Set<string>();
  const counted = new Set<string>();
  let memberships = 0;
  let billableMs = 0;
  let nonBillableMs = 0;
  let entryCount = 0;
  for (const group of groups) {
    for (const client of group.clients) {
      memberships++;
      members.add(client.uuid);
      if (!client.time) continue;
      linked.add(client.uuid);
      if (counted.has(client.time.localId)) continue;
      counted.add(client.time.localId);
      billableMs += client.time.billableMs;
      nonBillableMs += client.time.nonBillableMs;
      entryCount += client.time.entryCount;
    }
  }
  return {
    memberships,
    members: members.size,
    linked: linked.size,
    time: counted.size ? { billableMs, nonBillableMs, entryCount } : null,
  };
}

export function cell(value: string | number) {
  let text = String(value);
  if (/^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

// Keep each visible membership, including unlinked clients and empty groups. The numeric columns
// can be summed safely even if a linked client belongs to more than one selected group.
export function groupCsv(groups: DirectoryGroup[], { from, to }: GroupRange, pilot = false) {
  const hours = (ms: number) => (ms / 3_600_000).toFixed(pilot ? 7 : 4);
  const rows: (string | number)[][] = [
    [
      'Group',
      'Group ID',
      'Client',
      'XPM client ID',
      'Xero active client list',
      pilot ? 'Pilot status' : 'Timekeeper link',
      'Time counted under',
      'From (Brisbane)',
      'To (Brisbane)',
      'Completed entries',
      pilot ? 'Pilot hours' : 'Completed hours',
      'Billable hours',
      'Non-billable hours',
    ],
  ];
  const counted = new Map<string, string>();
  for (const group of groups) {
    for (const client of group.clients.length ? group.clients : [null]) {
      const time = client?.time;
      const previous = time ? counted.get(time.localId) : undefined;
      if (time && previous === undefined) counted.set(time.localId, group.name);
      rows.push([
        group.name,
        group.uuid,
        client?.name ?? '',
        client?.uuid ?? '',
        !client
          ? ''
          : client.active === undefined
            ? 'Not checked'
            : client.active
              ? 'Active'
              : 'Outside active list',
        !client
          ? group.hiddenMembers
            ? 'No active clients'
            : 'Empty group'
          : pilot
            ? time
              ? 'Pilot only'
              : 'Outside pilot'
            : time
              ? 'Linked'
              : 'Unlinked',
        previous ?? (time ? group.name : ''),
        from,
        to,
        ...(time && previous === undefined
          ? [
              time.entryCount,
              hours(time.billableMs + time.nonBillableMs),
              hours(time.billableMs),
              hours(time.nonBillableMs),
            ]
          : ['', '', '', '']),
      ]);
    }
  }
  return rows.map((row) => row.map(cell).join(',')).join('\n') + '\n';
}
