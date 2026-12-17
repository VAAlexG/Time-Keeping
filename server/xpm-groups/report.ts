import { parseLocalDate } from '../time';
import { XpmProblem } from '../xpm/types';
import type { GroupTime } from './types';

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

/** One row per established client link, even if a member belongs to several groups. */
export async function groupReport(
  db: D1Database,
  input: { tenantId: string; clientUuids: string[]; from: string; to: string },
): Promise<Map<string, GroupTime>> {
  const { startMs, endMs } = reportRange(input);
  if (!input.clientUuids.length) return new Map();

  // Keep inactive links for historical reporting. Filtering in the LEFT JOIN
  // distinguishes a linked client with zero time from an unlinked group member.
  const { results } = await db
    .prepare(
      `WITH clipped AS (
         SELECT l.client_uuid AS uuid, l.client_id AS localId, e.id AS entryId, e.billable,
                MIN(e.end_at, ?2) - MAX(e.start_at, ?1) AS duration
         FROM xpm_catalogue_client_links l
         LEFT JOIN time_entries e ON e.client_id = l.client_id AND e.work_type = 'client'
           AND e.end_at IS NOT NULL AND e.start_at < ?2 AND e.end_at > ?1
           AND (e.amendment_window_id IS NULL OR e.locked_at IS NOT NULL)
         WHERE l.tenant_id = ?3 AND l.client_uuid IN (SELECT value FROM json_each(?4))
       )
       SELECT uuid, localId, COUNT(entryId) AS entryCount,
              COALESCE(SUM(duration) FILTER (WHERE billable = 1), 0) AS billableMs,
              COALESCE(SUM(duration) FILTER (WHERE billable = 0), 0) AS nonBillableMs
       FROM clipped GROUP BY uuid, localId`,
    )
    .bind(startMs, endMs, input.tenantId, JSON.stringify([...new Set(input.clientUuids)]))
    .all<GroupTime & { uuid: string }>();

  return new Map(results.map(({ uuid, ...time }) => [uuid, time]));
}
