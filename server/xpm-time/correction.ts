import { guard } from './review';
import { integer, text, XpmTimeProblem } from './types';

export interface LockedEntryTimeCorrectionInput {
  entryId: string;
  expectedRevision: number;
  correctionId: string;
  actorUserId: string;
  reason: string;
  lineageDurationChanged: boolean;
  now: number;
}

const AFFECTED_ENTRIES = `SELECT affected.id FROM time_entries affected
  JOIN time_entries corrected ON corrected.id = ?
  WHERE affected.id = corrected.id OR (? = 1
    AND COALESCE(affected.segment_root_id, affected.id) =
      COALESCE(corrected.segment_root_id, corrected.id)
    AND affected.segment_index > corrected.segment_index)`;

const UNSAFE_DELIVERY = `EXISTS (SELECT 1 FROM xpm_time_deliveries d
  WHERE d.entry_id IN (${AFFECTED_ENTRIES}) AND (
    d.state NOT IN ('queued', 'blocked', 'cancelled', 'accepted') OR
    (d.state <> 'accepted' AND (d.attempts <> 0 OR d.lease_token IS NOT NULL
      OR d.lease_until <> 0 OR d.post_started_at IS NOT NULL OR d.remote_time_uuid IS NOT NULL
      OR EXISTS (SELECT 1 FROM xpm_time_receipts r WHERE r.delivery_id = d.id)))
  ))`;

/**
 * Compose into ONE db.batch: guards before changing the source; writes after
 * inserting locked_entry_corrections. This protects existing history even when
 * XPM delivery is disabled. Authentication/authorisation remains the caller's
 * responsibility; no provider request or automatic replacement approval occurs.
 */
export function lockedEntryTimeCorrection(
  db: D1Database,
  input: LockedEntryTimeCorrectionInput,
): { guards: D1PreparedStatement[]; writes: D1PreparedStatement[] } {
  // Existing local IDs predate provider UUIDs and can be non-UUID strings.
  const entryId = text(input.entryId, 200);
  const correctionId = text(input.correctionId, 200);
  const actorUserId = text(input.actorUserId, 200);
  const expectedRevision = integer(input.expectedRevision, 1, Number.MAX_SAFE_INTEGER - 1);
  const now = integer(input.now, 0);
  const reason = text(input.reason, 1000);
  if (reason.trim().length < 5 || typeof input.lineageDurationChanged !== 'boolean')
    throw new XpmTimeProblem(
      'INPUT',
      'A valid correction reason and lineage decision are required.',
    );
  const lineageChanged = Number(input.lineageDurationChanged);
  const affected = [entryId, lineageChanged];
  const correctionProof = `EXISTS (
    SELECT 1 FROM locked_entry_corrections c JOIN time_entries e ON e.id = c.entry_id
    WHERE c.id = ? AND c.entry_id = ? AND c.actor_user_id = ?
      AND c.from_revision = ? AND c.to_revision = ? AND c.reason = ? AND c.created_at = ?
      AND e.revision = c.to_revision AND e.locked_at IS NOT NULL
      AND e.close_period_id = c.close_period_id
  )`;
  return {
    guards: [
      guard(
        db,
        `EXISTS (SELECT 1 FROM time_entries WHERE id = ? AND revision = ? AND locked_at IS NOT NULL)
        AND EXISTS (SELECT 1 FROM users WHERE id = ?)
        AND NOT EXISTS (SELECT 1 FROM locked_entry_corrections WHERE id = ?)
        AND NOT ${UNSAFE_DELIVERY}`,
        [entryId, expectedRevision, actorUserId, correctionId, ...affected],
      ),
    ],
    writes: [
      guard(db, `${correctionProof} AND NOT ${UNSAFE_DELIVERY}`, [
        correctionId,
        entryId,
        actorUserId,
        expectedRevision,
        expectedRevision + 1,
        reason,
        now,
        ...affected,
      ]),
      db
        .prepare(
          `INSERT INTO xpm_time_events(id,actor_id,actor_email,action,entity_id,details_json,created_at)
          SELECT ? || ':' || d.id, u.id, u.email,
            CASE WHEN d.state = 'accepted' THEN 'delivery.source_corrected' ELSE 'delivery.cancelled_by_correction' END,
            d.id, json_object('correctionId', ?, 'correctedEntryId', ?, 'affectedEntryId', d.entry_id,
              'sourceRevision', d.source_revision, 'previousState', d.state,
              'lineageDurationChanged', json(?), 'reason', ?), ?
          FROM xpm_time_deliveries d JOIN users u ON u.id = ?
          WHERE d.entry_id IN (${AFFECTED_ENTRIES}) AND d.state IN ('queued','blocked','accepted')`,
        )
        .bind(
          correctionId,
          correctionId,
          entryId,
          JSON.stringify(input.lineageDurationChanged),
          reason,
          now,
          actorUserId,
          ...affected,
        ),
      db
        .prepare(
          `UPDATE xpm_time_deliveries SET state='cancelled',source_drift=1,
            last_error_code='SOURCE_CORRECTED',updated_at=?
          WHERE entry_id IN (${AFFECTED_ENTRIES}) AND state IN ('queued','blocked')
            AND attempts=0 AND lease_token IS NULL AND lease_until=0
            AND post_started_at IS NULL AND remote_time_uuid IS NULL`,
        )
        .bind(now, ...affected),
      db
        .prepare(
          `UPDATE xpm_time_deliveries SET source_drift=1,last_error_code='SOURCE_CORRECTED',updated_at=?
          WHERE entry_id IN (${AFFECTED_ENTRIES}) AND state='accepted'`,
        )
        .bind(now, ...affected),
    ],
  };
}
