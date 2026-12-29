import { parseLocalDate } from '../time';
import { XpmProblem } from '../xpm/types';
import { sha256 } from '../xero/crypto';
import type { GroupStaff, GroupTime } from './types';

function reportDate(value: string) {
  try {
    return parseLocalDate(value);
  } catch {
    throw new XpmProblem(
      'GROUP_DATE_RANGE',
      'Provide valid Brisbane dates in YYYY-MM-DD format.',
      400,
    );
  }
}

/** Inclusive Brisbane dates become a half-open interval in UTC milliseconds. */
export function reportRange(input: { from: string; to: string }) {
  const start = reportDate(input.from);
  const end = reportDate(input.to).plus({ days: 1 });
  if (end <= start || end > start.plus({ days: 366 }))
    throw new XpmProblem('GROUP_DATE_RANGE', 'Choose a report period of 1 to 366 days.', 400);
  return { startMs: start.toMillis(), endMs: end.toMillis() };
}

type ReportInput = { tenantId: string; clientUuids: string[]; from: string; to: string };
const MAX_ROWS = 20_000;
const MAX_STAFF = 500;

function tooLarge(): never {
  throw new XpmProblem(
    'GROUP_REPORT_LIMIT',
    'This report has too many client and staff combinations. Choose a shorter period.',
    400,
  );
}

/** One row per established client link, even if a member belongs to several groups. */
export async function groupReport(db: D1Database, input: ReportInput) {
  return (await groupReportWithStaff(db, input)).times;
}

/** Derive staff and client totals from the same D1 read, including unattributed entries. */
export async function groupReportWithStaff(
  db: D1Database,
  input: ReportInput,
): Promise<{ times: Map<string, GroupTime>; staff: GroupStaff[] }> {
  const { startMs, endMs } = reportRange(input);
  const times = new Map<string, GroupTime>();
  if (!input.clientUuids.length) return { times, staff: [] };

  // Keep inactive links for historical reporting. Filtering in the LEFT JOIN
  // distinguishes a linked client with zero time from an unlinked group member.
  const { results } = await db
    .prepare(
      `WITH clipped AS (
         SELECT l.client_uuid AS uuid, l.client_id AS localId, e.id AS entryId, e.billable, e.user_id AS userId,
                MIN(e.end_at, ?2) - MAX(e.start_at, ?1) AS duration
         FROM xpm_catalogue_client_links l
         LEFT JOIN time_entries e ON e.client_id = l.client_id AND e.work_type = 'client'
           AND e.end_at IS NOT NULL AND e.start_at < ?2 AND e.end_at > ?1
           AND (e.amendment_window_id IS NULL OR e.locked_at IS NOT NULL)
         WHERE l.tenant_id = ?3 AND l.client_uuid IN (SELECT value FROM json_each(?4))
       ), totals AS (
         SELECT uuid, localId, userId, COUNT(entryId) AS entryCount,
                COALESCE(SUM(duration) FILTER (WHERE billable = 1), 0) AS billableMs,
                COALESCE(SUM(duration) FILTER (WHERE billable = 0), 0) AS nonBillableMs
         FROM clipped GROUP BY uuid, localId, userId
       )
       SELECT t.*, CASE WHEN instr(u.display_name,'@')=0 THEN trim(u.display_name) END AS staffName
       FROM totals t LEFT JOIN users u ON u.id=t.userId
       ORDER BY t.uuid, t.userId LIMIT ?5`,
    )
    .bind(
      startMs,
      endMs,
      input.tenantId,
      JSON.stringify([...new Set(input.clientUuids)]),
      MAX_ROWS + 1,
    )
    .all<GroupTime & { uuid: string; userId: string | null; staffName: string | null }>();
  if (results.length > MAX_ROWS) tooLarge();

  const byUser = new Map<string | null, Omit<GroupStaff, 'staffId'>>();
  for (const { uuid, userId, staffName, ...time } of results) {
    const total = times.get(uuid) ?? {
      localId: time.localId,
      entryCount: 0,
      billableMs: 0,
      nonBillableMs: 0,
    };
    total.entryCount += time.entryCount;
    total.billableMs += time.billableMs;
    total.nonBillableMs += time.nonBillableMs;
    times.set(uuid, total);
    if (!time.entryCount) continue;

    const person: Omit<GroupStaff, 'staffId'> = byUser.get(userId) ?? {
      name: userId === null ? 'Unattributed' : staffName || 'Staff member',
      clients: [],
    };
    person.clients.push({ uuid, time });
    byUser.set(userId, person);
    if (byUser.size > MAX_STAFF) tooLarge();
  }

  // Display names may be duplicated or fall back to an email. Keep the staff
  // filter stable across date ranges without exposing the underlying account ID.
  const staff = await Promise.all(
    [...byUser].map(async ([userId, person]) => ({
      ...person,
      staffId:
        userId === null ? 'unattributed' : await sha256(`group-report:${input.tenantId}:${userId}`),
    })),
  );
  const labels = new Map<string, number>();
  for (const { name } of staff) labels.set(name, (labels.get(name) ?? 0) + 1);
  for (const person of staff) {
    if (
      person.staffId !== 'unattributed' &&
      (person.name === 'Staff member' || (labels.get(person.name) ?? 0) > 1)
    )
      person.name += ` (${person.staffId.slice(0, 6)})`;
  }
  staff.sort((a, b) => a.name.localeCompare(b.name, 'en-AU'));
  return { times, staff };
}
