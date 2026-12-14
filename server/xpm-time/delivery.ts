import { sha256 } from '../xero/crypto';
import { createTimeReceipt, listStaff, readJobTasks, readTime } from './provider';
import {
  assertRuntimeConnection,
  atomic,
  control,
  CURRENT_REVIEW_SQL,
  event,
  guard,
  recordProviderPause,
  requireTarget,
  RUNTIME_CONNECTION_SQL,
  runtimeValues,
  sourceEntry,
  sourceFingerprint,
  type Control,
} from './review';
import {
  requireAdmin,
  requireEnabled,
  text,
  uuid,
  validateAuth,
  validatePayload,
  XpmTimeProblem,
  type DeliveryState,
  type ProviderOptions,
  type RemoteTime,
  type TimeActor,
  type TimeAuth,
  type TimePayload,
  type XpmTimeEnv,
} from './types';

const LEASE_MS = 60_000;
export type ResolveTimeAuth = () => Promise<TimeAuth>;
export interface DeliveryRow {
  id: string;
  entry_id: string;
  source_revision: number;
  source_hash: string;
  source_snapshot_json: string;
  tenant_id: string;
  connection_id: string;
  connection_revision: number;
  control_revision: number;
  job_id: string;
  job_uuid: string;
  job_client_uuid: string;
  job_task_uuid: string;
  generic_task_uuid: string;
  staff_uuid: string;
  payload_json: string;
  payload_hash: string;
  expected_read_task_uuid: string;
  expected_billable: number;
  state: DeliveryState;
  attempts: number;
  lease_token: string | null;
  lease_until: number;
  remote_time_uuid: string | null;
  last_error_code: string | null;
}
export interface DeliveryResult {
  deliveryId: string;
  state: DeliveryState;
  remoteTimeUuid: string | null;
  errorCode: string | null;
}

export async function deliveryRow(db: D1Database, id: string): Promise<DeliveryRow> {
  const row = await db
    .prepare('SELECT * FROM xpm_time_deliveries WHERE id=?')
    .bind(id)
    .first<DeliveryRow>();
  if (!row) throw new XpmTimeProblem('DELIVERY', 'The delivery record does not exist.', 404);
  return row;
}
async function result(db: D1Database, id: string): Promise<DeliveryResult> {
  const row = await deliveryRow(db, id);
  return {
    deliveryId: id,
    state: row.state,
    remoteTimeUuid: row.remote_time_uuid,
    errorCode: row.last_error_code,
  };
}
function targetForRow(current: Control, row: DeliveryRow): void {
  requireTarget(current);
  if (
    current.revision !== row.control_revision ||
    current.tenant_id !== row.tenant_id ||
    current.connection_id !== row.connection_id ||
    current.connection_revision !== row.connection_revision
  )
    throw new XpmTimeProblem(
      'CONNECTION_CHANGED',
      'The approved delivery belongs to a different target revision.',
      409,
    );
}
function available(current: Control, now: number): void {
  if (current.paused) throw new XpmTimeProblem('PAUSED', 'XPM time delivery is paused.', 409);
  if (current.throttle_until > now)
    throw new XpmTimeProblem(
      'RATE_LIMIT',
      'XPM requests are paused until the retry time.',
      429,
      Math.ceil((current.throttle_until - now) / 1000),
    );
}
function safeProblem(error: unknown): XpmTimeProblem {
  return error instanceof XpmTimeProblem
    ? error
    : new XpmTimeProblem(
        'UNCONFIRMED',
        'The operation did not finish with confirmed evidence.',
        503,
      );
}
async function markProblem(
  env: XpmTimeEnv,
  row: DeliveryRow,
  code: string,
  now: number,
  drift: string[] | null = null,
) {
  await env.DB.prepare(
    `UPDATE xpm_time_deliveries
    SET state=CASE WHEN attempts=0 THEN 'blocked' ELSE 'uncertain' END,
      lease_token=NULL,lease_until=0,last_error_code=?,drift_fields_json=?,updated_at=?
    WHERE id=? AND lease_token=? AND state IN ('leased','sending','awaiting_readback')`,
  )
    .bind(code, drift ? JSON.stringify(drift) : null, now, row.id, row.lease_token)
    .run();
}

/** A vanished worker is never evidence that a POST failed to reach Xero. */
export async function quarantineExpiredDeliveries(
  env: XpmTimeEnv,
  now = Date.now(),
): Promise<number> {
  requireEnabled(env);
  const changed = await env.DB.prepare(
    `UPDATE xpm_time_deliveries
    SET state=CASE WHEN attempts=0 THEN 'blocked' ELSE 'uncertain' END,
      lease_token=NULL,lease_until=0,last_error_code='LEASE_EXPIRED',updated_at=?
    WHERE state IN ('leased','sending','awaiting_readback') AND lease_until<=?`,
  )
    .bind(now, now)
    .run();
  return changed.meta.changes ?? 0;
}
async function payloadFor(row: DeliveryRow): Promise<TimePayload> {
  if ((await sha256(row.payload_json)) !== row.payload_hash)
    throw new XpmTimeProblem(
      'PAYLOAD_INTEGRITY',
      'The immutable payload failed its integrity check.',
      409,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    throw new XpmTimeProblem('PAYLOAD_INTEGRITY', 'The immutable payload is unreadable.', 409);
  }
  return validatePayload(parsed);
}
async function currentSource(env: XpmTimeEnv, row: DeliveryRow): Promise<void> {
  if ((await sourceFingerprint(await sourceEntry(env.DB, row.entry_id))) !== row.source_hash)
    throw new XpmTimeProblem('SOURCE_CHANGED', 'The local source changed after approval.', 409);
}
function differences(remote: RemoteTime, row: DeliveryRow, payload: TimePayload): string[] {
  const drift: string[] = [];
  if (remote.jobNumber !== payload.job) drift.push('job');
  if (remote.taskUuid !== row.expected_read_task_uuid) drift.push('task');
  if (remote.staffUuid !== payload.staffUuid) drift.push('staff');
  if (remote.workDate !== payload.date) drift.push('workDate');
  if (remote.minutes !== payload.minutes) drift.push('minutes');
  if (remote.note !== payload.note) drift.push('note');
  if (remote.billable !== Boolean(row.expected_billable)) drift.push('billable');
  return drift;
}

async function recordReceipt(
  env: XpmTimeEnv,
  row: DeliveryRow,
  remoteId: string,
  source: 'create' | 'reconciliation',
  now: number,
) {
  // Save independently before a lease/uniqueness CAS. Even a lost CAS must retain the returned UUID.
  await env.DB.prepare('INSERT INTO xpm_time_receipts VALUES(?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), row.id, row.tenant_id, remoteId, source, now)
    .run();
}
async function checkOwner(env: XpmTimeEnv, row: DeliveryRow, remoteId: string): Promise<void> {
  const owner = await env.DB.prepare(
    `SELECT id FROM xpm_time_deliveries
    WHERE tenant_id=? AND remote_time_uuid=? AND id<>?`,
  )
    .bind(row.tenant_id, remoteId, row.id)
    .first();
  if (owner)
    throw new XpmTimeProblem(
      'REMOTE_OWNED',
      'That XPM time UUID already belongs to another local delivery.',
      409,
    );
}
async function acceptReadback(
  env: XpmTimeEnv,
  actor: TimeActor,
  row: DeliveryRow,
  auth: TimeAuth,
  remoteId: string,
  payload: TimePayload,
  options: ProviderOptions,
  manual = false,
): Promise<void> {
  const clock = options.clock ?? Date.now;
  if (!manual) targetForRow(await control(env), row);
  await assertRuntimeConnection(env, auth, clock());
  const remote = await readTime(auth, remoteId, options);
  const drift = differences(remote, row, payload);
  if (drift.length) {
    await markProblem(env, row, 'READBACK_MISMATCH', clock(), drift);
    return;
  }
  const sourceDrift =
    (await sourceFingerprint(await sourceEntry(env.DB, row.entry_id))) !== row.source_hash;
  if (!manual && sourceDrift)
    throw new XpmTimeProblem('SOURCE_CHANGED', 'The local source changed after approval.', 409);
  const now = clock();
  await atomic(env.DB, [
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_time_deliveries x WHERE x.id=? AND x.state='awaiting_readback'
      AND x.lease_token=? AND x.lease_until>? ${manual ? '' : `AND ${CURRENT_REVIEW_SQL}`}) AND ${RUNTIME_CONNECTION_SQL}`,
      [row.id, row.lease_token, now, ...runtimeValues(auth)],
    ),
    env.DB.prepare(
      `UPDATE xpm_time_deliveries SET state='accepted',remote_time_uuid=?,remote_invoice_task_uuid=?,
      accepted_at=?,updated_at=?,lease_token=NULL,lease_until=0,last_error_code=NULL,drift_fields_json=NULL,source_drift=?,acceptance_mode=? WHERE id=?`,
    ).bind(
      remoteId,
      remote.invoiceTaskUuid,
      now,
      now,
      Number(sourceDrift),
      manual ? 'manual-reconciliation' : 'initial-readback',
      row.id,
    ),
    event(
      env.DB,
      actor,
      'uuid_readback_accepted',
      row.id,
      {
        remoteTimeUuid: remoteId,
        sourceDrift,
        manualReconciliation: manual,
        observedConnectionId: auth.connectionId,
        observedConnectionRevision: auth.connectionRevision,
      },
      now,
    ),
  ]);
}

/** Explicit dispatch only. At most one POST can ever start for this approval. */
export async function dispatchDelivery(
  env: XpmTimeEnv,
  actor: TimeActor,
  input: { deliveryId: string },
  resolveAuth: ResolveTimeAuth,
  options: ProviderOptions = {},
): Promise<DeliveryResult> {
  requireAdmin(actor);
  requireEnabled(env);
  const id = uuid(input.deliveryId),
    clock = options.clock ?? Date.now;
  await quarantineExpiredDeliveries(env, clock());
  const before = await deliveryRow(env.DB, id);
  if (before.state !== 'queued') return result(env.DB, id);
  const current = await control(env);
  targetForRow(current, before);
  available(current, clock());
  const auth = validateAuth(await resolveAuth(), [
    'practicemanager.staff.read',
    'practicemanager.job.read',
    'practicemanager.time',
  ]);
  requireTarget(current, auth);
  const lease = crypto.randomUUID(),
    now = clock();
  const row = await env.DB.prepare(
    `UPDATE xpm_time_deliveries AS x
    SET state='leased',lease_token=?,lease_until=?,updated_at=?
    WHERE id=? AND state='queued' AND attempts=0 AND ${CURRENT_REVIEW_SQL}
      AND EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND paused=0 AND throttle_until<=?)
      AND EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND throttle_until<=?) RETURNING *`,
  )
    .bind(lease, now + LEASE_MS, now, id, now, now)
    .first<DeliveryRow>();
  if (!row) {
    await env.DB.prepare(
      `UPDATE xpm_time_deliveries SET state='blocked',last_error_code='REVIEW_CHANGED',updated_at=?
      WHERE id=? AND state='queued'`,
    )
      .bind(clock(), id)
      .run();
    return result(env.DB, id);
  }
  try {
    const payload = await payloadFor(row);
    await currentSource(env, row);
    const staff = await listStaff(auth, options);
    if (!staff.some((item) => item.uuid === row.staff_uuid))
      throw new XpmTimeProblem(
        'STAFF_CHANGED',
        'The approved staff UUID is no longer returned.',
        409,
      );
    const job = await readJobTasks(auth, payload.job, options);
    const task = job.tasks.find((item) => item.uuid === row.job_task_uuid);
    if (
      job.uuid !== row.job_uuid ||
      job.clientUuid !== row.job_client_uuid ||
      !task ||
      task.taskUuid !== row.generic_task_uuid ||
      task.completed ||
      task.billable !== Boolean(row.expected_billable)
    )
      throw new XpmTimeProblem(
        'TASK_CHANGED',
        'The approved job/task or billability changed. No time was sent.',
        409,
      );
    await currentSource(env, row);
    // Refresh/recheck the actual server connection immediately before the durable POST fence.
    const writeAuth = validateAuth(await resolveAuth(), [
      'practicemanager.staff.read',
      'practicemanager.job.read',
      'practicemanager.time',
    ]);
    const latest = await control(env);
    targetForRow(latest, row);
    requireTarget(latest, writeAuth);
    available(latest, clock());
    const sendingAt = clock();
    const started = await env.DB.prepare(
      `UPDATE xpm_time_deliveries AS x SET state='sending',attempts=1,
      post_started_at=?,lease_until=?,updated_at=? WHERE id=? AND state='leased' AND attempts=0
      AND lease_token=? AND lease_until>? AND ${CURRENT_REVIEW_SQL}
      AND EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND paused=0 AND throttle_until<=?)
      AND EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND throttle_until<=?) RETURNING id`,
    )
      .bind(sendingAt, sendingAt + LEASE_MS, sendingAt, id, lease, sendingAt, sendingAt, sendingAt)
      .first();
    if (!started)
      throw new XpmTimeProblem(
        'PRE_WRITE_FENCE',
        'The review or lease changed before the create attempt.',
        409,
      );
    const remoteId = await createTimeReceipt(writeAuth, payload, {
      ...options,
      writeEnabled: true,
    });
    await recordReceipt(env, row, remoteId, 'create', clock());
    await checkOwner(env, row, remoteId);
    const receiptAt = clock();
    const saved = await env.DB.prepare(
      `UPDATE xpm_time_deliveries SET state='awaiting_readback',remote_time_uuid=?,
      lease_until=?,updated_at=? WHERE id=? AND state='sending' AND lease_token=? AND lease_until>? RETURNING id`,
    )
      .bind(remoteId, receiptAt + LEASE_MS, receiptAt, id, lease, receiptAt)
      .first();
    if (!saved)
      throw new XpmTimeProblem(
        'RECEIPT_FENCE',
        'The create receipt was retained but its delivery lease changed.',
        409,
      );
    await acceptReadback(env, actor, row, writeAuth, remoteId, payload, options);
  } catch (error) {
    const problem = safeProblem(error);
    try {
      await recordProviderPause(env, auth, problem, clock());
      await markProblem(env, row, problem.code, clock());
    } catch {
      // The durable sending marker still prevents retries; expiry will quarantine it.
      throw new XpmTimeProblem(
        'PERSISTENCE',
        'Delivery evidence could not be fully saved. No further create attempt is allowed.',
        503,
        0,
        'uncertain',
      );
    }
  }
  return result(env.DB, id);
}

/** A reviewed candidate UUID may settle an uncertain delivery; this method only performs GETs. */
export async function reconcileDelivery(
  env: XpmTimeEnv,
  actor: TimeActor,
  input: { deliveryId: string; remoteTimeUuid: string; reason: string },
  resolveAuth: ResolveTimeAuth,
  options: ProviderOptions = {},
): Promise<DeliveryResult> {
  requireAdmin(actor);
  requireEnabled(env);
  const id = uuid(input.deliveryId),
    remoteId = uuid(input.remoteTimeUuid),
    reason = text(input.reason, 500);
  const clock = options.clock ?? Date.now;
  await quarantineExpiredDeliveries(env, clock());
  const before = await deliveryRow(env.DB, id);
  if (before.state === 'accepted') {
    if (before.remote_time_uuid !== remoteId)
      throw new XpmTimeProblem(
        'REMOTE_OWNED',
        'This delivery already has a different accepted UUID.',
        409,
      );
    return result(env.DB, id);
  }
  if (before.attempts !== 1 || before.state !== 'uncertain')
    throw new XpmTimeProblem(
      'RECONCILIATION_STATE',
      'Only an uncertain create attempt may be reconciled.',
      409,
    );
  if (before.remote_time_uuid !== null && before.remote_time_uuid !== remoteId)
    throw new XpmTimeProblem(
      'REMOTE_OWNED',
      'Reconcile the existing receipt UUID; it cannot be replaced.',
      409,
    );
  const current = await control(env);
  // Pausing stops creates, but allows a deliberate read-only recovery of the same target.
  if (current.tenant_id === before.tenant_id && current.throttle_until > clock())
    available({ ...current, paused: 0 }, clock());
  const auth = validateAuth(await resolveAuth(), ['practicemanager.time']);
  if (auth.tenantId !== before.tenant_id)
    throw new XpmTimeProblem(
      'CONNECTION_CHANGED',
      'Select the same original practice before reconciling its receipt.',
      409,
    );
  await assertRuntimeConnection(env, auth, clock());
  await checkOwner(env, before, remoteId);
  const now = clock(),
    lease = crypto.randomUUID();
  const row = await env.DB.prepare(
    `UPDATE xpm_time_deliveries SET state='awaiting_readback',lease_token=?,lease_until=?,updated_at=?
    WHERE id=? AND state='uncertain' AND attempts=1 AND lease_until<=? RETURNING *`,
  )
    .bind(lease, now + LEASE_MS, now, id, now)
    .first<DeliveryRow>();
  if (!row)
    throw new XpmTimeProblem(
      'RECONCILIATION_BUSY',
      'Another recovery operation owns this delivery.',
      409,
    );
  try {
    await recordReceipt(env, row, remoteId, 'reconciliation', clock());
    await event(
      env.DB,
      actor,
      'reconciliation_requested',
      id,
      {
        remoteTimeUuid: remoteId,
        reason,
        observedConnectionId: auth.connectionId,
        observedConnectionRevision: auth.connectionRevision,
      },
      clock(),
    ).run();
    const payload = await payloadFor(row);
    await acceptReadback(env, actor, row, auth, remoteId, payload, options, true);
  } catch (error) {
    const problem = safeProblem(error);
    await recordProviderPause(env, auth, problem, clock());
    await markProblem(env, row, problem.code, clock());
  }
  return result(env.DB, id);
}
