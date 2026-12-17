import type { PilotAction, PilotData, PilotEntry, PilotRequest } from '../server/xpm-groups/types';
import { api } from './api';
import { toBrisbaneLocalInput, todayBrisbane } from './format';
import { matchingGroups, matchesName, type GroupRange } from './xpm-groups-report';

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
  const clients = new Map<string, { uuid: string; name: string; groups: string[] }>();
  for (const group of matchingGroups(groups, groupId, search)) {
    const wholeGroup = !search.trim() || matchesName(group.name, search);
    for (const member of group.clients) {
      if (member.active !== true || (!wholeGroup && !matchesName(member.name, search))) continue;
      const existing = clients.get(member.uuid);
      if (existing) existing.groups.push(group.name);
      else clients.set(member.uuid, { uuid: member.uuid, name: member.name, groups: [group.name] });
    }
  }
  return [...clients.values()].sort(byName);
}

export function pilotGroups({ selected, groups }: PilotData) {
  const ids = new Set(selected.map((client) => client.uuid));
  return groups
    .map((group) => ({
      ...group,
      clients: group.clients.filter((member) => ids.has(member.uuid)).sort(byName),
    }))
    .filter((group) => group.clients.length)
    .sort(byName);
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

export function manualProblem(entries: PilotEntry[], startLocal: string, minutes: number) {
  const start = Date.parse(`${startLocal}:00+10:00`);
  if (!Number.isFinite(start) || toBrisbaneLocalInput(new Date(start).toISOString()) !== startLocal)
    return 'Choose a valid date and start time in Brisbane.';
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    return 'Enter 1 to 1,440 whole minutes.';
  const end = start + minutes * 60_000;
  if (entries.some((entry) => start < (entry.endAt ?? Infinity) && end > entry.startAt))
    return 'That time overlaps another pilot entry. Choose a different start or duration.';
  return '';
}

export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
}
