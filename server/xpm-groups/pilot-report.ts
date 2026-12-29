import { reportRange } from './report';
import type { ClientGroup, GroupTime, PilotEntry } from './types';

/** Use only pilot time. The same XPM member keeps one identity across group subtotals. */
export function pilotReport(
  groups: ClientGroup[],
  clientUuids: string[],
  entries: PilotEntry[],
  range: { from: string; to: string },
): ClientGroup[] {
  const totals = pilotTimes(clientUuids, entries, range);
  return groups.map((group) => ({
    ...group,
    clients: group.clients.map((client) => ({
      ...client,
      time: totals.get(client.uuid) ?? null,
    })),
  }));
}

export function pilotTimes(
  clientUuids: string[],
  entries: PilotEntry[],
  range: { from: string; to: string },
) {
  const { startMs, endMs } = reportRange(range);
  const totals = new Map<string, GroupTime>();
  for (const uuid of clientUuids)
    totals.set(uuid, { localId: uuid, entryCount: 0, billableMs: 0, nonBillableMs: 0 });

  for (const entry of entries) {
    const time = totals.get(entry.clientUuid);
    if (!time || entry.endAt === null) continue;
    const duration = Math.min(entry.endAt, endMs) - Math.max(entry.startAt, startMs);
    if (duration <= 0) continue;
    time.entryCount++;
    if (entry.billable) time.billableMs += duration;
    else time.nonBillableMs += duration;
  }
  return totals;
}
