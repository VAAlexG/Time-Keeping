import type {
  GroupTime,
  PilotAction,
  PilotData,
  PilotEntry,
  PilotRequest,
} from '../server/xpm-groups/types';
import { api } from './api';
import { toBrisbaneLocalInput, todayBrisbane } from './format';
import { cell, matchingGroups, matchesName, type GroupRange } from './xpm-groups-report';

type Change = { current: PilotData; action: PilotAction; csrf: string };

export function requestPilot({ from, to }: GroupRange, change?: Change) {
  const url = `/api/xpm-groups/pilot?${new URLSearchParams({ from, to })}`;
  const options: RequestInit = { cache: 'no-store', redirect: 'error' };
  if (!change) return api<PilotData>(url, options);
  const { current, action, csrf } = change;
  if (!csrf) throw new Error('Refresh your session before changing the pilot.');
  const request: PilotRequest = {
    ...action,
    expectedConnectionRevision: current.connectionRevision,
    expectedDirectoryRevision: current.directoryRevision,
    expectedRevision: current.revision,
  };
  return api<PilotData>(url, { ...options, method: 'POST', body: JSON.stringify(request) }, csrf);
}

const collator = new Intl.Collator('en-AU', { numeric: true, sensitivity: 'base' });
const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name);

// A client in several groups has just one selection and one pilot timesheet.
export function pilotOptions(groups: PilotData['groups'], groupId: string, search: string) {
  return distinctClients(matchingGroups(groups, groupId, search), search, true);
}

function distinctClients(groups: PilotData['groups'], search: string, activeOnly: boolean) {
  const clients = new Map<string, { uuid: string; name: string; groups: string[] }>();
  for (const group of groups) {
    const wholeGroup = !search.trim() || matchesName(group.name, search);
    for (const member of group.clients) {
      if (
        (activeOnly && member.active !== true) ||
        (!wholeGroup && !matchesName(member.name, search))
      )
        continue;
      const existing = clients.get(member.uuid);
      if (existing) existing.groups.push(group.name);
      else clients.set(member.uuid, { uuid: member.uuid, name: member.name, groups: [group.name] });
    }
  }
  return [...clients.values()].sort(byName);
}

export function pilotGroups({ selected, groups, team }: PilotData) {
  const clients = team?.flatMap((person) => person.clients) ?? selected;
  const ids = new Set(clients.map((client) => client.uuid));
  return groups
    .map((group) => ({
      ...group,
      clients: group.clients.filter((member) => ids.has(member.uuid)).sort(byName),
    }))
    .filter((group) => group.clients.length)
    .sort(byName);
}

function zero(localId: string): GroupTime {
  return { localId, entryCount: 0, billableMs: 0, nonBillableMs: 0 };
}

function addTime(total: GroupTime, time: GroupTime) {
  total.entryCount += time.entryCount;
  total.billableMs += time.billableMs;
  total.nonBillableMs += time.nonBillableMs;
}

// This copy is for pilotView only. The ledger, recorder and exports always use saved data.
export function pilotSample(data: PilotData, day: string) {
  const { team } = data;
  const peer = team?.find((person) => !person.self);
  const owner = team?.find((person) => person.self);
  if (team?.length !== 2 || !peer || !owner || peer.clients.length) return;

  const active = data.groups.map((group) => [
    ...new Set(group.clients.filter((c) => c.active).map((c) => c.uuid)),
  ]);
  const members = new Set(active.flat());
  const selected = data.selected.filter((c) => c.active && members.has(c.uuid)).map((c) => c.uuid);
  // Prefer clients with recorded hours, then other selections. Start an empty pilot
  // with two members of the same group, including practices that have only one.
  const recorded = new Set(owner.clients.filter((c) => c.time.entryCount).map((c) => c.uuid));
  const ids = selected.length
    ? selected.sort((a, b) => Number(recorded.has(b)) - Number(recorded.has(a)))
    : (active.find((group) => group.length >= 2) ?? active.find((group) => group.length));
  if (!ids?.length) return;

  const inRange = day >= data.from && day <= data.to;
  const includesSelf = data.entries.length === 0 && recorded.size === 0;
  const preview = team.map((person) => {
    if (person.self && !includesSelf) return person;
    const minutes = person.self ? [75, 15] : [90, 30];
    const totals = new Map(person.clients.map(({ uuid }) => [uuid, zero(uuid)]));
    for (const [index, duration] of minutes.entries()) {
      const uuid = ids[index] ?? ids[0];
      const time = totals.get(uuid) ?? zero(uuid);
      if (inRange) {
        time.entryCount++;
        if (index === 0) time.billableMs += duration * 60_000;
        else time.nonBillableMs += duration * 60_000;
      }
      totals.set(uuid, time);
    }
    return { ...person, clients: Array.from(totals, ([uuid, time]) => ({ uuid, time })) };
  });
  return { data: { ...data, team: preview }, includesSelf, inRange };
}

// Group membership can overlap. Build one row per person and distinct client, then
// put the combined client total back on each membership for GroupHours.
export function pilotView(data: PilotData, group = '', client = '', staff = '') {
  const groups = pilotGroups(data);
  const groupId = groups.some((g) => g.uuid === group) ? group : '';
  const scoped = matchingGroups(groups, groupId, '');
  const options = distinctClients(scoped, '', false);
  const clientId = options.some((c) => c.uuid === client) ? client : '';
  const staffId = data.team?.some((p) => p.staffId === staff) ? staff : '';
  const included = options.filter((c) => !clientId || c.uuid === clientId);
  const combined = new Map(included.map((c) => [c.uuid, zero(c.uuid)]));
  const people = data.team
    ?.filter((p) => !staffId || p.staffId === staffId)
    .map((person) => {
      const times = new Map(person.clients.map((c) => [c.uuid, c.time]));
      const total = zero(person.staffId);
      const rows = included.map((c) => {
        const time = times.get(c.uuid) ?? zero(c.uuid);
        addTime(total, time);
        addTime(combined.get(c.uuid)!, time);
        return { ...c, time };
      });
      return { staffId: person.staffId, name: person.name, self: person.self, total, rows };
    });
  const visible = scoped
    .map((g) => ({
      ...g,
      clients: g.clients
        .filter((c) => combined.has(c.uuid))
        .map((c) => ({
          ...c,
          time: people ? combined.get(c.uuid)! : c.time,
        })),
    }))
    .filter((g) => g.clients.length);
  const members = new Set(groups.flatMap((g) => g.clients.map((c) => c.uuid)));
  const missing = data.selected.filter((c) => !members.has(c.uuid)).length;
  return { groups, options, groupId, clientId, staffId, visible, people, missing };
}

export function pilotTeamCsv(
  people: NonNullable<ReturnType<typeof pilotView>['people']>,
  { from, to }: GroupRange,
) {
  const hours = (ms: number) => (ms / 3_600_000).toFixed(7);
  const rows: (number | string)[][] = [
    [
      'Staff member',
      'Client',
      'XPM client ID',
      'Groups in report',
      'From (Brisbane)',
      'To (Brisbane)',
      'Completed entries',
      'Pilot hours',
      'Billable hours',
      'Non-billable hours',
    ],
  ];
  for (const person of people) {
    for (const { name, uuid, groups, time } of person.rows) {
      rows.push([
        person.name,
        name,
        uuid,
        groups.join(' · '),
        from,
        to,
        time.entryCount,
        hours(time.billableMs + time.nonBillableMs),
        hours(time.billableMs),
        hours(time.nonBillableMs),
      ]);
    }
  }
  return rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

// Prefer the next free half-hour during a simulated day, including when entering several clients.
export function suggestedStart(entries: PilotEntry[], date = todayBrisbane()) {
  const first = Date.parse(`${date}T09:00:00+10:00`);
  let start = first;
  for (const entry of [...entries].sort((a, b) => a.startAt - b.startAt)) {
    if (entry.startAt >= start + 30 * 60_000) break;
    if (entry.endAt !== null && entry.endAt > start)
      start = Math.ceil(entry.endAt / 60_000) * 60_000;
  }
  return toBrisbaneLocalInput(new Date(start).toISOString());
}

export function manualProblem(
  entries: PilotEntry[],
  startLocal: string,
  minutes: number,
  editingId?: string,
) {
  const start = Date.parse(`${startLocal}:00+10:00`);
  if (!Number.isFinite(start) || toBrisbaneLocalInput(new Date(start).toISOString()) !== startLocal)
    return 'Choose a valid date and start time in Brisbane.';
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    return 'Enter 1 to 1,440 whole minutes.';
  const end = start + minutes * 60_000;
  if (
    entries.some(
      (entry) => entry.id !== editingId && start < (entry.endAt ?? Infinity) && end > entry.startAt,
    )
  )
    return 'That time overlaps another pilot entry. Choose a different start or duration.';
  return '';
}

// Original pilot entries predate source tracking. Never round a timer down to whole minutes.
export function editableMinutes(entry: PilotEntry) {
  if (entry.source === 'timer' || entry.endAt === null || entry.startAt % 60_000 !== 0) return null;
  const minutes = (entry.endAt - entry.startAt) / 60_000;
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440 ? minutes : null;
}

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
}
