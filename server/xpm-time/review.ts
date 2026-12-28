import { DateTime } from 'luxon';
import { sha256 } from '../xero/crypto';
import { listStaff, readJobTasks } from './provider';
import {
  integer,
  requireAdmin,
  requireEnabled,
  timeEnabled,
  text,
  uuid,
  validateAuth,
  validatePayload,
  XpmTimeProblem,
  type ProviderOptions,
  type TaskIdKind,
  type TimeActor,
  type TimeAuth,
  type TimePayload,
  type XpmTimeEnv,
} from './types';

export interface Control {
  revision: number;
  paused: number;
  tenant_id: string | null;
  connection_id: string | null;
  connection_revision: number | null;
  cutover_at: number | null;
  time_zone: string | null;
  task_input_kind: TaskIdKind | null;
  task_read_kind: TaskIdKind | null;
  contract_evidence_ref: string | null;
  throttle_until: number;
}
export interface TargetInput {
  expectedRevision: number;
  confirmedTenantId: string;
  cutoverAt: number;
  timeZone: string;
  taskInputKind: TaskIdKind;
  taskReadKind: TaskIdKind;
  /** A reviewed evidence record, not a boolean pretending to establish live semantics. */
  contractEvidenceRef: string;
}
interface StaffLink {
  staff_uuid: string;
  revision: number;
}
export interface TaskLink {
  job_uuid: string;
  job_number: string;
  client_uuid: string;
  job_task_uuid: string;
  generic_task_uuid: string;
  billable: number;
  revision: number;
}
export interface SourceEntry {
  id: string;
  revision: number;
  user_id: string;
  client_id: string;
  job_id: string;
  work_type: string;
  start_at: number;
  end_at: number | null;
  locked_at: number | null;
  billable: number;
  client_description: string;
  segment_root_id: string | null;
  segment_index: number;
  lineage_before_ms: number;
}
export interface PreviewInput {
  entryId: string;
  jobTaskUuid: string;
}
export interface DeliveryPreview {
  entryId: string;
  sourceRevision: number;
  sourceHash: string;
  sourceSnapshotJson: string;
  lineageBeforeMs: number;
  tenantId: string;
  connectionId: string;
  connectionRevision: number;
  controlRevision: number;
  catalogueGeneration: number;
  catalogueRunId: string;
  userId: string;
  clientId: string;
  jobId: string;
  jobUuid: string;
  jobClientUuid: string;
  jobTaskUuid: string;
  genericTaskUuid: string;
  staffUuid: string;
  staffMappingRevision: number;
  taskMappingRevision: number;
  expectedReadTaskUuid: string;
  expectedBillable: boolean;
  payload: TimePayload;
  payloadHash: string;
  previewHash: string;
  exactDurationMs: number;
  roundingDeltaSeconds: number;
  contractEvidenceRef: string;
}

export function event(
  db: D1Database,
  actor: TimeActor,
  action: string,
  entityId: string,
  details: unknown,
  now: number,
) {
  return db
    .prepare('INSERT INTO xpm_time_events VALUES(?,?,?,?,?,?,?)')
    .bind(
      crypto.randomUUID(),
      actor.id,
      actor.email,
      action,
      entityId,
      JSON.stringify(details),
      now,
    );
}
export function guard(db: D1Database, expression: string, values: (string | number | null)[] = []) {
  return db
    .prepare(
      `INSERT INTO xpm_time_transaction_guard(id,asserted)
    VALUES(1,CASE WHEN ${expression} THEN 1 ELSE 0 END)
    ON CONFLICT(id) DO UPDATE SET asserted=excluded.asserted`,
    )
    .bind(...values);
}
export async function atomic(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await db.batch(statements);
  } catch {
    throw new XpmTimeProblem(
      'CONFLICT',
      'The review context changed or another delivery already owns this entry. Refresh before continuing.',
      409,
    );
  }
}
export async function control(env: XpmTimeEnv): Promise<Control> {
  const result = await env.DB.prepare('SELECT * FROM xpm_time_control WHERE id=1').first<Control>();
  if (!result) throw new XpmTimeProblem('MIGRATION', 'Apply the XPM time-delivery migration.', 503);
  return result;
}
export function requireTarget(current: Control, auth?: TimeAuth): void {
  if (
    !current.tenant_id ||
    !current.connection_id ||
    !current.connection_revision ||
    current.cutover_at === null ||
    !current.time_zone ||
    !current.task_input_kind ||
    !current.task_read_kind ||
    !current.contract_evidence_ref
  )
    throw new XpmTimeProblem(
      'SETUP',
      'Review the time-delivery target and live contract evidence first.',
      409,
    );
  if (
    auth &&
    (auth.tenantId !== current.tenant_id ||
      auth.connectionId !== current.connection_id ||
      auth.connectionRevision !== current.connection_revision)
  )
    throw new XpmTimeProblem(
      'CONNECTION_CHANGED',
      'The current XPM connection differs from the approved delivery target.',
      409,
    );
}

export const RUNTIME_CONNECTION_SQL = `EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND connected=1 AND reconnect_required=0
  AND tenant_id=? AND connection_id=? AND connection_revision=?)`;
export function runtimeValues(auth: TimeAuth): [string, string, number] {
  return [auth.tenantId, auth.connectionId, auth.connectionRevision];
}
export async function assertRuntimeConnection(env: XpmTimeEnv, auth: TimeAuth, now = Date.now()) {
  const live = await env.DB.prepare(
    `SELECT throttle_until FROM xpm_connection WHERE id=1 AND ${RUNTIME_CONNECTION_SQL}`,
  )
    .bind(...runtimeValues(auth))
    .first<{ throttle_until: number }>();
  if (!live)
    throw new XpmTimeProblem(
      'CONNECTION_CHANGED',
      'The runtime XPM connection changed or was disconnected.',
      409,
    );
  if (live.throttle_until > now)
    throw new XpmTimeProblem(
      'RATE_LIMIT',
      'XPM requests are paused until the retry time.',
      429,
      Math.ceil((live.throttle_until - now) / 1000),
    );
}

/** Call this for provider resource failures; token-endpoint backoff is owned by OAuth. */
export async function recordProviderPause(
  env: XpmTimeEnv,
  auth: TimeAuth,
  error: unknown,
  now = Date.now(),
) {
  if (!(error instanceof XpmTimeProblem) || error.retryAfterSeconds <= 0) return;
  const until = now + Math.min(86400, error.retryAfterSeconds) * 1000;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE xpm_connection SET throttle_until=MAX(throttle_until,?) WHERE id=1
      AND connected=1 AND tenant_id=? AND connection_id=? AND connection_revision=?`,
    ).bind(until, ...runtimeValues(auth)),
    env.DB.prepare(
      `UPDATE xpm_time_control SET throttle_until=MAX(throttle_until,?) WHERE id=1
      AND tenant_id=? AND connection_id=? AND connection_revision=?`,
    ).bind(until, ...runtimeValues(auth)),
  ]);
}
async function providerRead<T>(
  env: XpmTimeEnv,
  auth: TimeAuth,
  options: ProviderOptions,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    await recordProviderPause(env, auth, error, (options.clock ?? Date.now)());
    throw error;
  }
}

interface CatalogueContext {
  generation: number;
  active_run_id: string;
  job_uuid: string;
  job_number: string;
  client_uuid: string;
  client_id: string;
}
async function catalogueContext(
  env: XpmTimeEnv,
  current: Control,
  jobId: string,
): Promise<CatalogueContext> {
  const linked = await env.DB.prepare(
    `SELECT c.generation,c.active_run_id,j.job_uuid,j.job_number,j.client_uuid,p.client_id
    FROM xpm_catalogue_control c JOIN xpm_catalogue_job_links j ON j.tenant_id=c.tenant_id
    JOIN xpm_catalogue_client_links p ON p.tenant_id=j.tenant_id AND p.client_uuid=j.client_uuid
    JOIN jobs local ON local.id=j.job_id AND local.client_id=p.client_id
    JOIN xpm_catalogue_runs r ON r.id=c.active_run_id AND r.state='applied'
    WHERE c.id=1 AND c.source='xpm' AND c.tenant_id=? AND j.job_id=?
      AND j.last_seen_run_id=c.active_run_id AND p.last_seen_run_id=c.active_run_id
      AND r.tenant_id=c.tenant_id AND r.connection_id=? AND r.connection_revision=?`,
  )
    .bind(current.tenant_id, jobId, current.connection_id, current.connection_revision)
    .first<CatalogueContext>();
  if (!linked)
    throw new XpmTimeProblem(
      'CATALOGUE',
      'A current, promoted XPM client/job crosswalk for this connection is required.',
      409,
    );
  return linked;
}
export async function configureTarget(
  env: XpmTimeEnv,
  actor: TimeActor,
  authInput: TimeAuth,
  input: TargetInput,
  now = Date.now(),
) {
  requireAdmin(actor);
  requireEnabled(env);
  const auth = validateAuth(authInput, [
    'practicemanager.job.read',
    'practicemanager.staff.read',
    'practicemanager.time',
  ]);
  if (uuid(input.confirmedTenantId) !== auth.tenantId)
    throw new XpmTimeProblem('PRACTICE', 'Confirm the exact selected practice UUID.');
  integer(input.expectedRevision);
  integer(input.cutoverAt, 0);
  const zone = text(input.timeZone, 100);
  if (!DateTime.fromMillis(now, { zone }).isValid)
    throw new XpmTimeProblem('TIME_ZONE', 'Choose a valid practice time zone.');
  if (
    ![input.taskInputKind, input.taskReadKind].every((kind) =>
      ['job-task-instance', 'generic-task'].includes(kind),
    )
  )
    throw new XpmTimeProblem(
      'TASK_CONTRACT',
      'Explicitly identify the proven request and readback task UUID meanings.',
    );
  const evidence = text(input.contractEvidenceRef, 500);
  await atomic(env.DB, [
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND revision=?) AND ${RUNTIME_CONNECTION_SQL}`,
      [input.expectedRevision, ...runtimeValues(auth)],
    ),
    env.DB.prepare(
      `UPDATE xpm_time_control SET revision=revision+1,paused=1,
      throttle_until=CASE WHEN tenant_id=? AND connection_id=? THEN throttle_until ELSE 0 END,
      tenant_id=?,connection_id=?,connection_revision=?,cutover_at=?,time_zone=?,task_input_kind=?,task_read_kind=?,contract_evidence_ref=?,updated_at=? WHERE id=1`,
    ).bind(
      auth.tenantId,
      auth.connectionId,
      auth.tenantId,
      auth.connectionId,
      auth.connectionRevision,
      input.cutoverAt,
      zone,
      input.taskInputKind,
      input.taskReadKind,
      evidence,
      now,
    ),
    event(env.DB, actor, 'target_reviewed_paused', auth.tenantId, { evidenceRef: evidence }, now),
  ]);
  return control(env);
}
export async function setTimePaused(
  env: XpmTimeEnv,
  actor: TimeActor,
  input: { expectedRevision: number; paused: boolean; acknowledgeContractEvidence?: boolean },
  now = Date.now(),
) {
  requireAdmin(actor);
  requireEnabled(env);
  if (typeof input.paused !== 'boolean')
    throw new XpmTimeProblem('INPUT', 'Specify the paused state.');
  const current = await control(env);
  requireTarget(current);
  if (!input.paused && input.acknowledgeContractEvidence !== true)
    throw new XpmTimeProblem(
      'CONTRACT_ACKNOWLEDGEMENT',
      'Review the recorded live contract evidence before unpausing.',
    );
  await atomic(env.DB, [
    guard(env.DB, 'EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND revision=?)', [
      integer(input.expectedRevision),
    ]),
    env.DB.prepare('UPDATE xpm_time_control SET paused=?,updated_at=? WHERE id=1').bind(
      Number(input.paused),
      now,
    ),
    event(env.DB, actor, input.paused ? 'paused' : 'unpaused', current.tenant_id!, {}, now),
  ]);
  return control(env);
}

export async function reviewStaffMapping(
  env: XpmTimeEnv,
  actor: TimeActor,
  authInput: TimeAuth,
  input: { localUserId: string; staffUuid: string; expectedRevision: number },
  options: ProviderOptions = {},
) {
  requireAdmin(actor);
  requireEnabled(env);
  const auth = validateAuth(authInput, ['practicemanager.staff.read']);
  const current = await control(env);
  requireTarget(current, auth);
  await assertRuntimeConnection(env, auth, (options.clock ?? Date.now)());
  const userId = uuid(input.localUserId),
    staffUuid = uuid(input.staffUuid);
  integer(input.expectedRevision, 0);
  const staff = (await providerRead(env, auth, options, () => listStaff(auth, options))).find(
    (item) => item.uuid === staffUuid,
  );
  if (!staff)
    throw new XpmTimeProblem(
      'STAFF',
      'The explicitly selected staff UUID was not returned by XPM.',
      409,
    );
  const now = (options.clock ?? Date.now)();
  await atomic(env.DB, [
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND revision=?) AND ${RUNTIME_CONNECTION_SQL} AND
      EXISTS(SELECT 1 FROM users WHERE id=?) AND
      COALESCE((SELECT revision FROM xpm_time_staff_links WHERE tenant_id=? AND user_id=?),0)=?`,
      [
        current.revision,
        ...runtimeValues(auth),
        userId,
        auth.tenantId,
        userId,
        input.expectedRevision,
      ],
    ),
    env.DB.prepare(
      `INSERT INTO xpm_time_staff_links VALUES(?,?,?,1,?,?)
      ON CONFLICT(tenant_id,user_id) DO UPDATE SET staff_uuid=excluded.staff_uuid,revision=xpm_time_staff_links.revision+1,
      reviewed_by=excluded.reviewed_by,reviewed_at=excluded.reviewed_at`,
    ).bind(auth.tenantId, userId, staffUuid, actor.id, now),
    event(env.DB, actor, 'staff_mapping_reviewed', userId, { staffUuid }, now),
  ]);
  return { localUserId: userId, staffUuid, revision: input.expectedRevision + 1 };
}

export async function reviewTaskMapping(
  env: XpmTimeEnv,
  actor: TimeActor,
  authInput: TimeAuth,
  input: { localJobId: string; jobNumber: string; jobTaskUuid: string; expectedRevision: number },
  options: ProviderOptions = {},
) {
  requireAdmin(actor);
  requireEnabled(env);
  const auth = validateAuth(authInput, ['practicemanager.job.read']);
  const current = await control(env);
  requireTarget(current, auth);
  await assertRuntimeConnection(env, auth, (options.clock ?? Date.now)());
  const jobId = uuid(input.localJobId),
    taskUuid = uuid(input.jobTaskUuid);
  integer(input.expectedRevision, 0);
  const linked = await catalogueContext(env, current, jobId);
  if (input.jobNumber !== linked.job_number)
    throw new XpmTimeProblem(
      'CATALOGUE',
      'Use the job number from the current authoritative crosswalk.',
      409,
    );
  const job = await providerRead(env, auth, options, () =>
    readJobTasks(auth, input.jobNumber, options),
  );
  if (job.uuid !== linked.job_uuid || job.clientUuid !== linked.client_uuid)
    throw new XpmTimeProblem(
      'CATALOGUE',
      'The provider job/client no longer matches the authoritative crosswalk.',
      409,
    );
  const task = job.tasks.find((item) => item.uuid === taskUuid);
  if (!task || task.completed)
    throw new XpmTimeProblem('TASK', 'Choose a returned, incomplete job-task instance.', 409);
  const now = (options.clock ?? Date.now)();
  await atomic(env.DB, [
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND revision=?) AND ${RUNTIME_CONNECTION_SQL} AND
      EXISTS(SELECT 1 FROM jobs WHERE id=? AND active=1) AND
      EXISTS(SELECT 1 FROM xpm_catalogue_control c
        JOIN xpm_catalogue_job_links j ON j.tenant_id=c.tenant_id
        JOIN xpm_catalogue_client_links p ON p.tenant_id=j.tenant_id AND p.client_uuid=j.client_uuid
        JOIN jobs local ON local.id=j.job_id AND local.client_id=p.client_id
        WHERE c.id=1 AND c.source='xpm' AND c.tenant_id=? AND c.generation=? AND c.active_run_id=?
          AND j.job_id=? AND j.job_uuid=? AND j.job_number=? AND j.client_uuid=?
          AND j.last_seen_run_id=c.active_run_id AND p.last_seen_run_id=c.active_run_id) AND
      COALESCE((SELECT revision FROM xpm_time_task_links WHERE tenant_id=? AND job_id=? AND job_task_uuid=?),0)=?`,
      [
        current.revision,
        ...runtimeValues(auth),
        jobId,
        auth.tenantId,
        linked.generation,
        linked.active_run_id,
        jobId,
        job.uuid,
        job.jobNumber,
        job.clientUuid,
        auth.tenantId,
        jobId,
        taskUuid,
        input.expectedRevision,
      ],
    ),
    env.DB.prepare(
      `INSERT INTO xpm_time_task_links VALUES(?,?,?,?,?,?,?,?,1,?,?)
      ON CONFLICT(tenant_id,job_id,job_task_uuid) DO UPDATE SET job_uuid=excluded.job_uuid,job_number=excluded.job_number,
      client_uuid=excluded.client_uuid,generic_task_uuid=excluded.generic_task_uuid,billable=excluded.billable,
      revision=xpm_time_task_links.revision+1,reviewed_by=excluded.reviewed_by,reviewed_at=excluded.reviewed_at`,
    ).bind(
      auth.tenantId,
      jobId,
      job.uuid,
      job.jobNumber,
      job.clientUuid,
      taskUuid,
      task.taskUuid,
      Number(task.billable),
      actor.id,
      now,
    ),
    event(
      env.DB,
      actor,
      'task_mapping_reviewed',
      jobId,
      { jobUuid: job.uuid, jobTaskUuid: task.uuid, genericTaskUuid: task.taskUuid },
      now,
    ),
  ]);
  return {
    localJobId: jobId,
    jobUuid: job.uuid,
    jobTaskUuid: task.uuid,
    genericTaskUuid: task.taskUuid,
    revision: input.expectedRevision + 1,
  };
}

export async function sourceEntry(db: D1Database, entryId: string): Promise<SourceEntry> {
  const row = await db
    .prepare(
      `SELECT e.id,e.revision,e.user_id,e.client_id,e.job_id,e.work_type,e.start_at,e.end_at,
    e.locked_at,e.billable,e.client_description,e.segment_root_id,e.segment_index,
    COALESCE((SELECT SUM(s.end_at-s.start_at) FROM time_entries s
      WHERE COALESCE(s.segment_root_id,s.id)=COALESCE(e.segment_root_id,e.id) AND s.segment_index<e.segment_index),0) AS lineage_before_ms
    FROM time_entries e WHERE e.id=?`,
    )
    .bind(entryId)
    .first<SourceEntry>();
  if (!row) throw new XpmTimeProblem('ENTRY', 'The selected time entry does not exist.', 404);
  return row;
}
export async function sourceFingerprint(row: SourceEntry): Promise<string> {
  return sha256(JSON.stringify(row));
}

export async function previewDelivery(
  env: XpmTimeEnv,
  actor: TimeActor,
  input: PreviewInput,
): Promise<DeliveryPreview> {
  requireAdmin(actor);
  requireEnabled(env);
  const current = await control(env);
  requireTarget(current);
  const entryId = uuid(input.entryId),
    jobTaskUuid = uuid(input.jobTaskUuid);
  const row = await sourceEntry(env.DB, entryId);
  if (
    !row.end_at ||
    row.end_at <= row.start_at ||
    row.locked_at === null ||
    row.work_type !== 'client' ||
    !row.user_id ||
    !row.client_id ||
    !row.job_id
  )
    throw new XpmTimeProblem(
      'ENTRY',
      'Only locked, completed client/job time can be approved.',
      409,
    );
  if (row.start_at < current.cutover_at!)
    throw new XpmTimeProblem('CUTOVER', 'The entry predates the reviewed XPM time cutover.', 409);
  const start = DateTime.fromMillis(row.start_at, { zone: current.time_zone! });
  const end = DateTime.fromMillis(row.end_at - 1, { zone: current.time_zone! });
  if (!start.isValid || !end.isValid || start.toISODate() !== end.toISODate())
    throw new XpmTimeProblem(
      'WORK_DATE',
      'Split cross-midnight time before approving one work date.',
      409,
    );
  const staff = await env.DB.prepare(
    'SELECT staff_uuid,revision FROM xpm_time_staff_links WHERE tenant_id=? AND user_id=?',
  )
    .bind(current.tenant_id, row.user_id)
    .first<StaffLink>();
  const task = await env.DB.prepare(
    'SELECT * FROM xpm_time_task_links WHERE tenant_id=? AND job_id=? AND job_task_uuid=?',
  )
    .bind(current.tenant_id, row.job_id, jobTaskUuid)
    .first<TaskLink>();
  if (!staff || !task)
    throw new XpmTimeProblem(
      'MAPPING',
      'Explicitly review the staff and job-task mappings first.',
      409,
    );
  const linked = await catalogueContext(env, current, row.job_id);
  if (
    linked.job_uuid !== task.job_uuid ||
    linked.job_number !== task.job_number ||
    linked.client_uuid !== task.client_uuid ||
    linked.client_id !== row.client_id
  )
    throw new XpmTimeProblem(
      'CATALOGUE',
      'The entry and reviewed task must belong to the same current client/job crosswalk.',
      409,
    );
  if (Boolean(task.billable) !== Boolean(row.billable))
    throw new XpmTimeProblem(
      'BILLABILITY',
      'The selected task must match the intended billability; no override is sent.',
      409,
    );
  const previous = await env.DB.prepare(
    `SELECT 1 FROM xero_projects_upload_outbox WHERE entry_id=?
    AND (state<>'cancelled' OR attempts>0 OR remote_time_entry_id IS NOT NULL) LIMIT 1`,
  )
    .bind(entryId)
    .first();
  if (previous)
    throw new XpmTimeProblem(
      'PROJECTS_HISTORY',
      'Reconcile existing Projects delivery history before XPM approval.',
      409,
    );
  const duration = row.end_at - row.start_at;
  const minutes =
    Math.round((row.lineage_before_ms + duration) / 60000) -
    Math.round(row.lineage_before_ms / 60000);
  const payload = validatePayload({
    job: task.job_number,
    taskUuid:
      current.task_input_kind === 'job-task-instance' ? task.job_task_uuid : task.generic_task_uuid,
    staffUuid: staff.staff_uuid,
    date: start.toFormat('yyyyMMdd'),
    minutes,
    // notes is deliberately not selected by sourceEntry. Only the client-facing description is eligible.
    note: row.client_description.trim(),
  });
  const preview = {
    entryId,
    sourceRevision: row.revision,
    sourceHash: await sourceFingerprint(row),
    sourceSnapshotJson: JSON.stringify(row),
    lineageBeforeMs: row.lineage_before_ms,
    tenantId: current.tenant_id!,
    connectionId: current.connection_id!,
    connectionRevision: current.connection_revision!,
    controlRevision: current.revision,
    catalogueGeneration: linked.generation,
    catalogueRunId: linked.active_run_id,
    userId: row.user_id,
    clientId: row.client_id,
    jobId: row.job_id,
    jobUuid: task.job_uuid,
    jobClientUuid: task.client_uuid,
    jobTaskUuid: task.job_task_uuid,
    genericTaskUuid: task.generic_task_uuid,
    staffUuid: staff.staff_uuid,
    staffMappingRevision: staff.revision,
    taskMappingRevision: task.revision,
    expectedReadTaskUuid:
      current.task_read_kind === 'job-task-instance' ? task.job_task_uuid : task.generic_task_uuid,
    expectedBillable: Boolean(task.billable),
    payload,
    payloadHash: await sha256(JSON.stringify(payload)),
    exactDurationMs: duration,
    roundingDeltaSeconds: minutes * 60 - duration / 1000,
    contractEvidenceRef: current.contract_evidence_ref!,
  };
  return { ...preview, previewHash: await sha256(JSON.stringify(preview)) };
}

/** SQL predicates are also used immediately before marking the one possible POST attempt. */
export const CURRENT_REVIEW_SQL = `
  EXISTS(SELECT 1 FROM xpm_time_control c WHERE c.id=1 AND c.revision=x.control_revision
    AND c.tenant_id=x.tenant_id AND c.connection_id=x.connection_id AND c.connection_revision=x.connection_revision)
  AND EXISTS(SELECT 1 FROM xpm_connection c WHERE c.id=1 AND c.connected=1 AND c.reconnect_required=0
    AND c.tenant_id=x.tenant_id AND c.connection_id=x.connection_id AND c.connection_revision=x.connection_revision)
  AND EXISTS(SELECT 1 FROM xpm_catalogue_control c
    JOIN xpm_catalogue_job_links j ON j.tenant_id=c.tenant_id
    JOIN xpm_catalogue_client_links p ON p.tenant_id=j.tenant_id AND p.client_uuid=j.client_uuid
    JOIN jobs local ON local.id=j.job_id AND local.client_id=p.client_id
    JOIN xpm_catalogue_runs r ON r.id=c.active_run_id AND r.state='applied'
    WHERE c.id=1 AND c.source='xpm' AND c.tenant_id=x.tenant_id AND c.generation=x.catalogue_generation AND c.active_run_id=x.catalogue_run_id
      AND r.tenant_id=x.tenant_id AND r.connection_id=x.connection_id AND r.connection_revision=x.connection_revision
      AND j.job_id=x.job_id AND j.job_uuid=x.job_uuid AND j.client_uuid=x.job_client_uuid AND p.client_id=x.client_id
      AND j.job_number=json_extract(x.payload_json,'$.job') AND j.last_seen_run_id=c.active_run_id AND p.last_seen_run_id=c.active_run_id)
  AND EXISTS(SELECT 1 FROM time_entries e WHERE e.id=x.entry_id AND e.revision=x.source_revision
    AND e.end_at IS NOT NULL AND e.locked_at IS NOT NULL AND e.user_id=x.user_id AND e.client_id=x.client_id AND e.job_id=x.job_id
    AND e.work_type='client' AND e.start_at=json_extract(x.source_snapshot_json,'$.start_at')
    AND e.end_at=json_extract(x.source_snapshot_json,'$.end_at') AND e.billable=x.expected_billable
    AND e.client_description=json_extract(x.source_snapshot_json,'$.client_description')
    AND e.locked_at=json_extract(x.source_snapshot_json,'$.locked_at')
    AND e.segment_root_id IS json_extract(x.source_snapshot_json,'$.segment_root_id')
    AND e.segment_index=json_extract(x.source_snapshot_json,'$.segment_index')
    AND COALESCE((SELECT SUM(s.end_at-s.start_at) FROM time_entries s
      WHERE COALESCE(s.segment_root_id,s.id)=COALESCE(e.segment_root_id,e.id) AND s.segment_index<e.segment_index),0)=x.lineage_before_ms)
  AND EXISTS(SELECT 1 FROM xpm_time_staff_links s WHERE s.tenant_id=x.tenant_id AND s.user_id=x.user_id
    AND s.staff_uuid=x.staff_uuid AND s.revision=x.staff_mapping_revision)
  AND EXISTS(SELECT 1 FROM xpm_time_task_links t WHERE t.tenant_id=x.tenant_id AND t.job_id=x.job_id
    AND t.job_task_uuid=x.job_task_uuid AND t.job_uuid=x.job_uuid AND t.client_uuid=x.job_client_uuid
    AND t.generic_task_uuid=x.generic_task_uuid AND t.revision=x.task_mapping_revision AND t.billable=x.expected_billable
    AND t.job_number=json_extract(x.payload_json,'$.job'))
  AND NOT EXISTS(SELECT 1 FROM xero_projects_upload_outbox p WHERE p.entry_id=x.entry_id
    AND (p.state<>'cancelled' OR p.attempts>0 OR p.remote_time_entry_id IS NOT NULL))`;

export async function approveDelivery(
  env: XpmTimeEnv,
  actor: TimeActor,
  input: PreviewInput & { previewHash: string },
  now = Date.now(),
) {
  const preview = await previewDelivery(env, actor, input);
  if (preview.previewHash !== input.previewHash)
    throw new XpmTimeProblem(
      'REVIEW_CHANGED',
      'The preview changed. Review it again before approval.',
      409,
    );
  const id = crypto.randomUUID();
  await atomic(env.DB, [
    env.DB.prepare(
      `INSERT INTO xpm_time_deliveries
      (id,entry_id,source_revision,source_snapshot_json,source_hash,lineage_before_ms,tenant_id,connection_id,connection_revision,
       control_revision,catalogue_generation,catalogue_run_id,user_id,client_id,job_id,job_uuid,job_client_uuid,job_task_uuid,generic_task_uuid,staff_uuid,staff_mapping_revision,
       task_mapping_revision,expected_read_task_uuid,expected_billable,payload_json,payload_hash,preview_hash,exact_duration_ms,
       rounding_delta_seconds,approved_by,approved_by_email,approved_at,state,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?)`,
    ).bind(
      id,
      preview.entryId,
      preview.sourceRevision,
      preview.sourceSnapshotJson,
      preview.sourceHash,
      preview.lineageBeforeMs,
      preview.tenantId,
      preview.connectionId,
      preview.connectionRevision,
      preview.controlRevision,
      preview.catalogueGeneration,
      preview.catalogueRunId,
      preview.userId,
      preview.clientId,
      preview.jobId,
      preview.jobUuid,
      preview.jobClientUuid,
      preview.jobTaskUuid,
      preview.genericTaskUuid,
      preview.staffUuid,
      preview.staffMappingRevision,
      preview.taskMappingRevision,
      preview.expectedReadTaskUuid,
      Number(preview.expectedBillable),
      JSON.stringify(preview.payload),
      preview.payloadHash,
      preview.previewHash,
      preview.exactDurationMs,
      preview.roundingDeltaSeconds,
      actor.id,
      actor.email,
      now,
      now,
    ),
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_time_deliveries x WHERE x.id=? AND ${CURRENT_REVIEW_SQL})`,
      [id],
    ),
    event(env.DB, actor, 'delivery_approved', id, { previewHash: preview.previewHash }, now),
  ]);
  return { deliveryId: id, state: 'queued' as const };
}

export async function cancelUnsent(
  env: XpmTimeEnv,
  actor: TimeActor,
  input: { deliveryId: string; reason: string },
  now = Date.now(),
) {
  requireAdmin(actor);
  requireEnabled(env);
  const id = uuid(input.deliveryId),
    reason = text(input.reason, 500);
  await atomic(env.DB, [
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_time_deliveries WHERE id=? AND attempts=0 AND state IN ('queued','blocked') AND lease_token IS NULL)`,
      [id],
    ),
    env.DB.prepare("UPDATE xpm_time_deliveries SET state='cancelled',updated_at=? WHERE id=?").bind(
      now,
      id,
    ),
    event(env.DB, actor, 'unsent_cancelled', id, { reason }, now),
  ]);
  return { deliveryId: id, state: 'cancelled' as const };
}

export async function timeStatus(env: XpmTimeEnv, actor: TimeActor) {
  requireAdmin(actor);
  if (!timeEnabled(env))
    return {
      enabled: false,
      target: null,
      deliveries: [],
      staffMappings: [],
      taskMappings: [],
      receipts: [],
    };
  const target = await control(env);
  const deliveries = await env.DB.prepare(
    `SELECT id,entry_id,tenant_id,state,attempts,remote_time_uuid,
      remote_invoice_task_uuid,last_error_code,drift_fields_json,source_revision,source_drift,acceptance_mode,approved_at,accepted_at,updated_at FROM xpm_time_deliveries ORDER BY approved_at DESC,id DESC LIMIT 100`,
  ).all();
  const staff = await env.DB.prepare(
    'SELECT user_id,staff_uuid,revision FROM xpm_time_staff_links WHERE tenant_id=? ORDER BY user_id',
  )
    .bind(target.tenant_id)
    .all();
  const tasks = await env.DB.prepare(
    `SELECT job_id,job_uuid,job_number,client_uuid,job_task_uuid,generic_task_uuid,billable,revision
    FROM xpm_time_task_links WHERE tenant_id=? ORDER BY job_id,job_task_uuid`,
  )
    .bind(target.tenant_id)
    .all();
  const receipts = await env.DB.prepare(
    `SELECT delivery_id,tenant_id,remote_time_uuid,source,received_at FROM xpm_time_receipts
    ORDER BY received_at DESC,id DESC LIMIT 100`,
  ).all();
  return {
    enabled: true,
    target,
    deliveries: deliveries.results,
    staffMappings: staff.results,
    taskMappings: tasks.results,
    receipts: receipts.results,
  };
}
