import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approveDelivery,
  cancelUnsent,
  configureTarget,
  previewDelivery,
  reviewStaffMapping,
  reviewTaskMapping,
  setTimePaused,
  timeStatus,
} from '../server/xpm-time/review';
import {
  deliveryRow,
  dispatchDelivery,
  quarantineExpiredDeliveries,
  reconcileDelivery,
} from '../server/xpm-time/delivery';
import type { TimeActor, TimeAuth, XpmTimeEnv } from '../server/xpm-time/types';
import { lockedEntryTimeCorrection } from '../server/xpm-time/correction';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const START = Date.parse('2026-12-11T23:00:00Z');
afterEach(async () => {
  // Each synthetic legacy-history scenario starts before the next fixture's cutover.
  await env.DB.prepare("UPDATE xpm_catalogue_control SET source='legacy' WHERE id=1").run();
  await env.DB.prepare('DELETE FROM xero_projects_upload_outbox').run();
});
function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(withClosePeriod = false) {
  const ids = Object.fromEntries(
    [
      'user',
      'client',
      'job',
      'project',
      'entry',
      'tenant',
      'connection',
      'staff',
      'remoteClient',
      'remoteJob',
      'task',
      'generic',
      'time',
      'run',
      'period',
    ].map((key) => [key, crypto.randomUUID()]),
  ) as Record<
    | 'user'
    | 'client'
    | 'job'
    | 'project'
    | 'entry'
    | 'tenant'
    | 'connection'
    | 'staff'
    | 'remoteClient'
    | 'remoteJob'
    | 'task'
    | 'generic'
    | 'time'
    | 'run'
    | 'period',
    string
  >;
  const testEnv: XpmTimeEnv = { DB: env.DB, XPM_TIME_ENABLED: 'true' };
  const actor: TimeActor = { id: ids.user, email: 'reviewer@example.test', role: 'admin' };
  const auth: TimeAuth = {
    token: 'synthetic-time-token',
    tenantType: 'PRACTICEMANAGER',
    tenantId: ids.tenant,
    connectionId: ids.connection,
    connectionRevision: 1,
    scopes: [
      'practicemanager.client.read',
      'practicemanager.job.read',
      'practicemanager.staff.read',
      'practicemanager.time',
    ],
  };
  await env.DB.prepare(
    "UPDATE xpm_catalogue_control SET source='legacy',promotion_run_id=NULL WHERE id=1",
  ).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users(id,access_subject,email,display_name,role,created_at,updated_at,last_seen_at)
      VALUES(?,?,?,'Synthetic reviewer','admin',?,?,?)`,
    ).bind(ids.user, ids.user, `${ids.user}@example.test`, NOW, NOW, NOW),
    env.DB.prepare(
      `INSERT INTO projects(id,name,name_key,created_at) VALUES(?,'Synthetic legacy placeholder',?,?)`,
    ).bind(ids.project, ids.project, NOW),
    env.DB.prepare(
      `INSERT INTO clients(id,external_id,source,name,created_at,updated_at,synced_at) VALUES(?,?,'fyi','Synthetic client',?,?,?)`,
    ).bind(ids.client, ids.client, NOW, NOW, NOW),
    env.DB.prepare(
      `INSERT INTO jobs(id,external_id,client_id,source,name,created_at,updated_at,synced_at) VALUES(?,?,?,'fyi','Synthetic job',?,?,?)`,
    ).bind(ids.job, ids.job, ids.client, NOW, NOW, NOW),
    ...(withClosePeriod
      ? [
          env.DB.prepare(
            `INSERT INTO close_periods(id,coverage_from,cutoff_at,kind,status,reason,created_at,updated_at)
            VALUES(?,? ,?,'manual','closed','Synthetic correction period',?,?)`,
          ).bind(
            ids.period,
            START - 1,
            NOW + Number.parseInt(ids.period.slice(0, 8), 16),
            NOW,
            NOW,
          ),
        ]
      : []),
    env.DB.prepare(
      `INSERT INTO time_entries(id,project_id,user_id,work_type,client_id,job_id,notes,client_description,
      start_at,end_at,active_guard,billable,revision,locked_at,close_period_id,segment_root_id,segment_index,created_at,updated_at)
      VALUES(?,?,?,'client',?,?,'PRIVATE INTERNAL NOTE','Reviewed client description',?,?,NULL,1,1,?,?,?,0,?,?)`,
    ).bind(
      ids.entry,
      ids.project,
      ids.user,
      ids.client,
      ids.job,
      START,
      START + 90500,
      NOW,
      withClosePeriod ? ids.period : null,
      ids.entry,
      NOW,
      NOW,
    ),
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_runs(id,tenant_id,connection_id,connection_revision,base_generation,state,
      actor_id,started_at,completed_at,snapshot_sha256) VALUES(?,?,?,1,0,'applied',?,?,?,?)`,
    ).bind(ids.run, ids.tenant, ids.connection, ids.user, NOW, NOW, '0'.repeat(64)),
    env.DB.prepare('INSERT INTO xpm_catalogue_client_links VALUES(?,?,?,?,?,?,?)').bind(
      ids.tenant,
      ids.remoteClient,
      ids.client,
      ids.user,
      NOW,
      ids.run,
      NOW,
    ),
    env.DB.prepare('INSERT INTO xpm_catalogue_job_links VALUES(?,?,?,?,?,?,?,?,?)').bind(
      ids.tenant,
      ids.remoteJob,
      ids.job,
      ids.remoteClient,
      'J000123',
      ids.user,
      NOW,
      ids.run,
      NOW,
    ),
    env.DB.prepare(
      "UPDATE xpm_catalogue_control SET source='xpm',tenant_id=?,generation=1,active_run_id=? WHERE id=1",
    ).bind(ids.tenant, ids.run),
  ]);
  const staffBody = () => ({
    status: 'OK',
    staffList: [{ uuid: ids.staff, name: 'Synthetic staff', email: 'staff@example.test' }],
  });
  const jobBody = (overrides: Record<string, unknown> = {}) => ({
    status: 'OK',
    job: {
      id: 'J000123',
      uuid: ids.remoteJob,
      name: 'Synthetic job',
      client: { uuid: ids.remoteClient },
      tasks: [
        {
          uuid: ids.task,
          taskUuid: ids.generic,
          name: 'Synthetic task',
          billable: true,
          completed: false,
        },
      ],
      ...overrides,
    },
  });
  const remoteBody = (overrides: Record<string, unknown> = {}) => ({
    status: 'OK',
    time: {
      uuid: ids.time,
      job: { id: 'J000123' },
      task: { uuid: ids.task },
      staff: { uuid: ids.staff },
      date: '2026-12-12T00:00:00',
      minutes: 2,
      note: 'Reviewed client description',
      billable: true,
      invoiceTaskUuid: '',
      ...overrides,
    },
  });
  type Hook = (
    url: URL,
    init: RequestInit | undefined,
  ) => Response | undefined | Promise<Response | undefined>;
  const provider = (hook?: Hook) =>
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const intercepted = await hook?.(url, init);
      if (intercepted !== undefined) return intercepted;
      if (url.pathname.endsWith('staff.api/list')) return json(staffBody());
      if (url.pathname.endsWith('job.api/get/J000123')) return json(jobBody());
      if (url.pathname.endsWith('time.api/add')) return json(remoteBody());
      if (url.pathname.endsWith(`time.api/get/${ids.time}`)) return json(remoteBody());
      throw new Error('Unexpected synthetic provider route');
    });
  const revision = (await env.DB.prepare('SELECT revision FROM xpm_time_control WHERE id=1').first<{
    revision: number;
  }>())!.revision;
  await env.DB.prepare(
    `UPDATE xpm_connection SET connected=1,reconnect_required=0,tenant_id=?,connection_id=?,connection_revision=1,
    encrypted_tokens='synthetic-encrypted-placeholder',scopes_json=?,throttle_until=0 WHERE id=1`,
  )
    .bind(ids.tenant, ids.connection, JSON.stringify(auth.scopes))
    .run();
  const target = await configureTarget(
    testEnv,
    actor,
    auth,
    {
      expectedRevision: revision,
      confirmedTenantId: ids.tenant,
      cutoverAt: START - 1000,
      timeZone: 'Australia/Brisbane',
      taskInputKind: 'job-task-instance',
      taskReadKind: 'job-task-instance',
      contractEvidenceRef: 'synthetic-contract-evidence',
    },
    NOW,
  );
  const options = { fetcher: provider(), clock: () => NOW };
  await reviewStaffMapping(
    testEnv,
    actor,
    auth,
    { localUserId: ids.user, staffUuid: ids.staff, expectedRevision: 0 },
    options,
  );
  await reviewTaskMapping(
    testEnv,
    actor,
    auth,
    { localJobId: ids.job, jobNumber: 'J000123', jobTaskUuid: ids.task, expectedRevision: 0 },
    options,
  );
  const approve = async () => {
    const preview = await previewDelivery(testEnv, actor, {
      entryId: ids.entry,
      jobTaskUuid: ids.task,
    });
    return approveDelivery(
      testEnv,
      actor,
      { entryId: ids.entry, jobTaskUuid: ids.task, previewHash: preview.previewHash },
      NOW,
    );
  };
  const unpause = () =>
    setTimePaused(
      testEnv,
      actor,
      { expectedRevision: target.revision, paused: false, acknowledgeContractEvidence: true },
      NOW,
    );
  return {
    ids,
    testEnv,
    actor,
    auth,
    target,
    provider,
    staffBody,
    jobBody,
    remoteBody,
    approve,
    unpause,
  };
}

/** Valid historical Projects rows, retaining its original schema constraints. */
async function projectsHistory(
  f: Awaited<ReturnType<typeof fixture>>,
  state: 'queued' | 'provider_accepted' | 'needs_attention' | 'cancelled',
) {
  const { ids, actor } = f;
  const approval = crypto.randomUUID(),
    item = crypto.randomUUID(),
    outbox = crypto.randomUUID(),
    key = crypto.randomUUID();
  const project = crypto.randomUUID(),
    task = crypto.randomUUID(),
    user = crypto.randomUUID();
  // Seed earlier Projects history before the source switch; the production trigger stays enabled.
  await env.DB.prepare("UPDATE xpm_catalogue_control SET source='legacy' WHERE id=1").run();
  await env.DB.batch([
    env.DB.prepare(
      'UPDATE xero_projects_connection SET tenant_id=?,mapping_revision=1 WHERE id=1',
    ).bind(ids.tenant),
    env.DB.prepare('INSERT INTO xero_projects_client_links VALUES(?,?,?,?,1,?,?)').bind(
      ids.tenant,
      ids.client,
      ids.remoteClient,
      'Synthetic client',
      actor.id,
      NOW,
    ),
    env.DB.prepare('INSERT INTO xero_projects_user_links VALUES(?,?,?,?,1,?,?)').bind(
      ids.tenant,
      ids.user,
      user,
      'staff@example.test',
      actor.id,
      NOW,
    ),
    ...[
      ['project', project, ''],
      ['task', task, project],
      ['user', user, ''],
    ].map(([kind, id, parent]) =>
      env.DB.prepare('INSERT INTO xero_projects_catalog VALUES(?,?,?,?,?,1,?,1)').bind(
        ids.tenant,
        kind,
        id,
        parent,
        '{}',
        NOW,
      ),
    ),
    env.DB.prepare(
      `INSERT INTO xero_projects_entry_selections VALUES(?,?,?,?,'Project','Task','TIME','AUD',1,1,1,1,?,?)`,
    ).bind(ids.entry, ids.tenant, project, task, actor.id, NOW),
    env.DB.prepare(
      `INSERT INTO xero_projects_approvals(id,tenant_id,state,preview_hash,snapshot_json,warnings_json,approved_by_user_id,approved_by_email,approved_at)
      VALUES(?,?,'approved','hash','{}','[]',?,?,?)`,
    ).bind(approval, ids.tenant, actor.id, actor.email, NOW),
    env.DB.prepare(
      `INSERT INTO xero_projects_approval_items
      (id,approval_id,tenant_id,entry_id,source_revision,selection_revision,client_id,client_link_revision,user_id,user_link_revision,
       project_id,task_id,xero_user_id,project_catalogue_revision,task_catalogue_revision,user_catalogue_revision,source_snapshot_json,
       mapping_revision,mapping_snapshot_json,exact_duration_ms,rounded_minutes,rounding_delta_seconds,payload_json,payload_hash,idempotency_key,created_at)
      VALUES(?,?,?,?,1,1,?,1,?,1,?,?,?,1,1,1,'{"lineageDurationBeforeMs":0}',1,'{}',90500,2,29.5,'{}','hash',?,?)`,
    ).bind(
      item,
      approval,
      ids.tenant,
      ids.entry,
      ids.client,
      ids.user,
      project,
      task,
      user,
      key,
      NOW,
    ),
    env.DB.prepare(
      `INSERT INTO xero_projects_upload_outbox
      (id,approval_item_id,approval_id,tenant_id,project_id,entry_id,payload_json,payload_hash,idempotency_key,state,
       attempts,next_attempt_at,remote_time_entry_id,created_at,updated_at) VALUES(?,?,?,?,?,?,'{}','hash',?,?,?,?,?,?,?)`,
    ).bind(
      outbox,
      item,
      approval,
      ids.tenant,
      project,
      ids.entry,
      key,
      state,
      state === 'queued' || state === 'cancelled' ? 0 : 1,
      NOW,
      state === 'provider_accepted' ? crypto.randomUUID() : null,
      NOW,
      NOW,
    ),
  ]);
  if (state !== 'needs_attention')
    await env.DB.prepare("UPDATE xpm_catalogue_control SET source='xpm' WHERE id=1").run();
  return outbox;
}

describe('XPM reviewed mapping and immutable approval', () => {
  it('starts paused, requires explicit evidence acknowledgement and leaves dispatch disabled when its binding is absent', async () => {
    const f = await fixture();
    expect(f.target.paused).toBe(1);
    await expect(
      setTimePaused(f.testEnv, f.actor, { expectedRevision: f.target.revision, paused: false }),
    ).rejects.toHaveProperty('code', 'CONTRACT_ACKNOWLEDGEMENT');
    const approved = await f.approve(),
      fetcher = f.provider();
    await expect(
      dispatchDelivery(
        { ...f.testEnv, XPM_TIME_ENABLED: undefined },
        f.actor,
        approved,
        async () => f.auth,
        { fetcher },
      ),
    ).rejects.toHaveProperty('code', 'DISABLED');
    await expect(
      dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, { fetcher }),
    ).rejects.toHaveProperty('code', 'PAUSED');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects non-admin review before provider calls or local changes', async () => {
    const f = await fixture(),
      fetcher = f.provider();
    await expect(
      reviewStaffMapping(
        f.testEnv,
        { ...f.actor, role: 'employee' },
        f.auth,
        { localUserId: f.ids.user, staffUuid: f.ids.staff, expectedRevision: 1 },
        { fetcher },
      ),
    ).rejects.toHaveProperty('code', 'FORBIDDEN');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('freezes a lineage-aware duration and client-facing note without exporting internal notes', async () => {
    const f = await fixture();
    const preview = await previewDelivery(f.testEnv, f.actor, {
      entryId: f.ids.entry,
      jobTaskUuid: f.ids.task,
    });
    expect(preview).toMatchObject({
      exactDurationMs: 90500,
      roundingDeltaSeconds: 29.5,
      expectedReadTaskUuid: f.ids.task,
      catalogueGeneration: 1,
      catalogueRunId: f.ids.run,
      payload: { minutes: 2, date: '20261212', note: 'Reviewed client description' },
    });
    expect(JSON.stringify(preview)).not.toContain('PRIVATE INTERNAL');
    const approved = await f.approve();
    await expect(
      env.DB.prepare("UPDATE xpm_time_deliveries SET payload_json='{}' WHERE id=?")
        .bind(approved.deliveryId)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare('DELETE FROM xpm_time_deliveries WHERE id=?').bind(approved.deliveryId).run(),
    ).rejects.toThrow();
    await expect(f.approve()).rejects.toHaveProperty('code', 'CONFLICT');
  });

  it('invalidates preview approval when a mapping revision changes', async () => {
    const f = await fixture();
    const input = { entryId: f.ids.entry, jobTaskUuid: f.ids.task };
    const preview = await previewDelivery(f.testEnv, f.actor, input);
    await reviewStaffMapping(
      f.testEnv,
      f.actor,
      f.auth,
      { localUserId: f.ids.user, staffUuid: f.ids.staff, expectedRevision: 1 },
      { fetcher: f.provider() },
    );
    await expect(
      approveDelivery(f.testEnv, f.actor, { ...input, previewHash: preview.previewHash }),
    ).rejects.toHaveProperty('code', 'REVIEW_CHANGED');
  });

  it('does not map a provider job unrelated to the authoritative local crosswalk', async () => {
    const f = await fixture(),
      fetcher = f.provider();
    await expect(
      reviewTaskMapping(
        f.testEnv,
        f.actor,
        f.auth,
        { localJobId: f.ids.job, jobNumber: 'J999', jobTaskUuid: f.ids.task, expectedRevision: 1 },
        { fetcher },
      ),
    ).rejects.toHaveProperty('code', 'CATALOGUE');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      reviewTaskMapping(
        f.testEnv,
        f.actor,
        f.auth,
        {
          localJobId: f.ids.job,
          jobNumber: 'J000123',
          jobTaskUuid: f.ids.task,
          expectedRevision: 1,
        },
        {
          fetcher: f.provider((url) =>
            url.pathname.includes('job.api')
              ? json(f.jobBody({ client: { uuid: crypto.randomUUID() } }))
              : undefined,
          ),
        },
      ),
    ).rejects.toHaveProperty('code', 'CATALOGUE');
  });

  it('fails stale mapping assertions even if the CHECK-backed guard row was removed', async () => {
    const f = await fixture();
    await env.DB.prepare('DELETE FROM xpm_time_transaction_guard').run();
    await expect(
      reviewStaffMapping(
        f.testEnv,
        f.actor,
        f.auth,
        { localUserId: f.ids.user, staffUuid: f.ids.staff, expectedRevision: 0 },
        { fetcher: f.provider() },
      ),
    ).rejects.toHaveProperty('code', 'CONFLICT');
    const row = await env.DB.prepare(
      'SELECT revision FROM xpm_time_staff_links WHERE tenant_id=? AND user_id=?',
    )
      .bind(f.ids.tenant, f.ids.user)
      .first();
    expect(row).toMatchObject({ revision: 1 });
  });

  it.each(['queued', 'provider_accepted', 'needs_attention'] as const)(
    'blocks independent XPM export of Projects %s history without altering it',
    async (state) => {
      const f = await fixture(),
        outbox = await projectsHistory(f, state);
      const before = await env.DB.prepare('SELECT * FROM xero_projects_upload_outbox WHERE id=?')
        .bind(outbox)
        .first();
      if (state === 'needs_attention') {
        await expect(
          env.DB.prepare("UPDATE xpm_catalogue_control SET source='xpm' WHERE id=1").run(),
        ).rejects.toThrow();
        await expect(f.approve()).rejects.toHaveProperty('code', 'CATALOGUE');
      } else await expect(f.approve()).rejects.toHaveProperty('code', 'PROJECTS_HISTORY');
      expect(
        await env.DB.prepare('SELECT * FROM xero_projects_upload_outbox WHERE id=?')
          .bind(outbox)
          .first(),
      ).toEqual(before);
    },
  );

  it('blocks reverse Projects reactivation after a wholly unsent cancellation is assigned to XPM', async () => {
    const f = await fixture(),
      outbox = await projectsHistory(f, 'cancelled');
    await f.approve();
    await expect(
      env.DB.prepare("UPDATE xero_projects_upload_outbox SET state='queued' WHERE id=?")
        .bind(outbox)
        .run(),
    ).rejects.toThrow();
  });

  it('permits only explicit cancellation of wholly unsent delivery and preserves the cancelled approval', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await cancelUnsent(f.testEnv, f.actor, {
      deliveryId: approved.deliveryId,
      reason: 'Review changed',
    });
    expect((await deliveryRow(env.DB, approved.deliveryId)).state).toBe('cancelled');
    expect((await f.approve()).deliveryId).not.toBe(approved.deliveryId);
  });
});

async function correctionBatch(
  f: Awaited<ReturnType<typeof fixture>>,
  durationChanged = false,
  omitCorrectionRecord = false,
) {
  const correctionId = crypto.randomUUID();
  const reason = 'Reviewed synthetic locked-entry correction';
  const parts = lockedEntryTimeCorrection(env.DB, {
    entryId: f.ids.entry,
    expectedRevision: 1,
    correctionId,
    actorUserId: f.ids.user,
    reason,
    lineageDurationChanged: durationChanged,
    now: NOW + 1,
  });
  return {
    correctionId,
    statements: [
      ...parts.guards,
      env.DB.prepare('INSERT INTO locked_entry_write_tokens VALUES(?,?,?,?)').bind(
        f.ids.entry,
        1,
        crypto.randomUUID(),
        Date.now() + 60000,
      ),
      env.DB.prepare(
        `UPDATE time_entries SET client_description='Corrected client description',
          end_at=end_at+?,revision=revision+1,updated_at=? WHERE id=? AND revision=1`,
      ).bind(durationChanged ? 30000 : 0, NOW + 1, f.ids.entry),
      ...(omitCorrectionRecord
        ? []
        : [
            env.DB.prepare(
              `INSERT INTO locked_entry_corrections(id,entry_id,close_period_id,actor_user_id,
                reason,from_revision,to_revision,before_json,after_json,created_at)
              VALUES(?,?,?,?,?,1,2,'{}','{}',?)`,
            ).bind(correctionId, f.ids.entry, f.ids.period, f.ids.user, reason, NOW + 1),
          ]),
      ...parts.writes,
    ],
  };
}

async function advanceDelivery(
  deliveryId: string,
  state: 'leased' | 'sending' | 'awaiting_readback' | 'uncertain',
) {
  const statements = [
    env.DB.prepare(
      "UPDATE xpm_time_deliveries SET state='leased',lease_token=?,lease_until=? WHERE id=?",
    ).bind(crypto.randomUUID(), NOW + 60000, deliveryId),
  ];
  if (state !== 'leased')
    statements.push(
      env.DB.prepare(
        "UPDATE xpm_time_deliveries SET state='sending',attempts=1,post_started_at=? WHERE id=?",
      ).bind(NOW, deliveryId),
    );
  if (state === 'awaiting_readback' || state === 'uncertain')
    statements.push(
      env.DB.prepare('UPDATE xpm_time_deliveries SET state=? WHERE id=?').bind(state, deliveryId),
    );
  await env.DB.batch(statements);
}

async function addCorrectionEntry(f: Awaited<ReturnType<typeof fixture>>, laterInLineage: boolean) {
  const entryId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO time_entries(id,project_id,user_id,work_type,client_id,job_id,notes,client_description,
      start_at,end_at,active_guard,billable,revision,locked_at,close_period_id,segment_root_id,
      segment_index,created_at,updated_at)
    SELECT ?,project_id,user_id,work_type,client_id,job_id,notes,client_description,
      start_at+300000,end_at+300000,NULL,billable,1,locked_at,close_period_id,?,?,created_at,updated_at
    FROM time_entries WHERE id=?`,
  )
    .bind(entryId, laterInLineage ? f.ids.entry : entryId, laterInLineage ? 1 : 0, f.ids.entry)
    .run();
  const preview = await previewDelivery(f.testEnv, f.actor, {
    entryId,
    jobTaskUuid: f.ids.task,
  });
  const approved = await approveDelivery(
    f.testEnv,
    f.actor,
    { entryId, jobTaskUuid: f.ids.task, previewHash: preview.previewHash },
    NOW,
  );
  return { entryId, ...approved };
}

describe('locked-entry correction and XPM history', () => {
  it.each(['leased', 'sending', 'awaiting_readback', 'uncertain'] as const)(
    'rolls the entire correction back if a delivery becomes %s after preparing the batch',
    async (state) => {
      const f = await fixture(true);
      const approved = await f.approve();
      const correction = await correctionBatch(f);
      await advanceDelivery(approved.deliveryId, state);
      // A deleted singleton must not turn the CHECK-backed fence into a no-op.
      await env.DB.prepare('DELETE FROM xpm_time_transaction_guard').run();
      await expect(env.DB.batch(correction.statements)).rejects.toThrow();
      expect(
        await env.DB.prepare('SELECT revision,client_description FROM time_entries WHERE id=?')
          .bind(f.ids.entry)
          .first(),
      ).toEqual({ revision: 1, client_description: 'Reviewed client description' });
      expect(
        await env.DB.prepare('SELECT id FROM locked_entry_corrections WHERE id=?')
          .bind(correction.correctionId)
          .first(),
      ).toBeNull();
      expect((await deliveryRow(env.DB, approved.deliveryId)).state).toBe(state);
      expect(
        (
          await env.DB.prepare('SELECT id FROM xpm_time_events WHERE id LIKE ?')
            .bind(`${correction.correctionId}:%`)
            .all()
        ).results,
      ).toEqual([]);
    },
  );

  it.each(['queued', 'blocked'] as const)(
    'cancels only a wholly unsent %s approval and audits its frozen source',
    async (state) => {
      const f = await fixture(true);
      const approved = await f.approve();
      if (state === 'blocked')
        await env.DB.prepare("UPDATE xpm_time_deliveries SET state='blocked' WHERE id=?")
          .bind(approved.deliveryId)
          .run();
      const before = await deliveryRow(env.DB, approved.deliveryId);
      f.testEnv.XPM_TIME_ENABLED = 'false';
      const correction = await correctionBatch(f);
      await env.DB.batch(correction.statements);
      expect(await deliveryRow(env.DB, approved.deliveryId)).toMatchObject({
        state: 'cancelled',
        attempts: 0,
        source_drift: 1,
        source_revision: 1,
        payload_json: before.payload_json,
        source_snapshot_json: before.source_snapshot_json,
        remote_time_uuid: null,
        last_error_code: 'SOURCE_CORRECTED',
      });
      const event = await env.DB.prepare(
        'SELECT action,details_json FROM xpm_time_events WHERE id=?',
      )
        .bind(`${correction.correctionId}:${approved.deliveryId}`)
        .first<{ action: string; details_json: string }>();
      expect(event?.action).toBe('delivery.cancelled_by_correction');
      expect(JSON.parse(event!.details_json)).toMatchObject({
        correctionId: correction.correctionId,
        correctedEntryId: f.ids.entry,
        affectedEntryId: f.ids.entry,
        previousState: state,
        sourceRevision: 1,
        lineageDurationChanged: false,
      });
    },
  );

  it('marks accepted time as locally changed without altering its receipt or permitting a second POST', async () => {
    const f = await fixture(true);
    const approved = await f.approve();
    await f.unpause();
    await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
      fetcher: f.provider(),
      clock: () => NOW,
    });
    const before = await deliveryRow(env.DB, approved.deliveryId);
    const receipts = await env.DB.prepare('SELECT * FROM xpm_time_receipts WHERE delivery_id=?')
      .bind(approved.deliveryId)
      .all();
    const correction = await correctionBatch(f);
    await env.DB.batch(correction.statements);
    expect(await deliveryRow(env.DB, approved.deliveryId)).toMatchObject({
      ...before,
      source_drift: 1,
      last_error_code: 'SOURCE_CORRECTED',
      updated_at: NOW + 1,
    });
    expect(
      (
        await env.DB.prepare('SELECT * FROM xpm_time_receipts WHERE delivery_id=?')
          .bind(approved.deliveryId)
          .all()
      ).results,
    ).toEqual(receipts.results);
    expect(
      await env.DB.prepare('SELECT action FROM xpm_time_events WHERE id=?')
        .bind(`${correction.correctionId}:${approved.deliveryId}`)
        .first(),
    ).toEqual({ action: 'delivery.source_corrected' });
    const fetcher = f.provider();
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, { fetcher }),
    ).toMatchObject({ state: 'accepted', remoteTimeUuid: f.ids.time });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(f.approve()).rejects.toHaveProperty('code', 'CONFLICT');
  });

  it('invalidates later lineage approvals after a duration correction and leaves unrelated entries alone', async () => {
    const f = await fixture(true);
    const approved = await f.approve();
    const later = await addCorrectionEntry(f, true);
    const unrelated = await addCorrectionEntry(f, false);
    const correction = await correctionBatch(f, true);
    await env.DB.batch(correction.statements);
    for (const deliveryId of [approved.deliveryId, later.deliveryId])
      expect(await deliveryRow(env.DB, deliveryId)).toMatchObject({
        state: 'cancelled',
        source_drift: 1,
        source_revision: 1,
      });
    expect(await deliveryRow(env.DB, unrelated.deliveryId)).toMatchObject({
      state: 'queued',
      source_drift: 0,
    });
    expect(
      await env.DB.prepare('SELECT revision FROM time_entries WHERE id=?')
        .bind(later.entryId)
        .first(),
    ).toEqual({ revision: 1 });
    expect(
      (
        await env.DB.prepare('SELECT id FROM xpm_time_events WHERE id LIKE ?')
          .bind(`${correction.correctionId}:%`)
          .all()
      ).results,
    ).toHaveLength(2);
  });

  it.each([true, false])(
    'includes a leased later segment only when duration changed is %s',
    async (durationChanged) => {
      const f = await fixture(true);
      const approved = await f.approve();
      const later = await addCorrectionEntry(f, true);
      await advanceDelivery(later.deliveryId, 'leased');
      const correction = await correctionBatch(f, durationChanged);
      if (durationChanged) await expect(env.DB.batch(correction.statements)).rejects.toThrow();
      else await env.DB.batch(correction.statements);
      expect((await deliveryRow(env.DB, approved.deliveryId)).state).toBe(
        durationChanged ? 'queued' : 'cancelled',
      );
      expect((await deliveryRow(env.DB, later.deliveryId)).state).toBe('leased');
    },
  );

  it('rolls source changes back when the exact audited correction record is missing', async () => {
    const f = await fixture(true);
    const approved = await f.approve();
    const correction = await correctionBatch(f, false, true);
    await expect(env.DB.batch(correction.statements)).rejects.toThrow();
    expect(
      await env.DB.prepare('SELECT revision FROM time_entries WHERE id=?')
        .bind(f.ids.entry)
        .first(),
    ).toEqual({ revision: 1 });
    expect((await deliveryRow(env.DB, approved.deliveryId)).state).toBe('queued');
  });
});

describe('XPM POST-once delivery and canonical readback', () => {
  it('records the receipt before the UUID GET, compares canonical fields and prevents a second send', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    const fetcher = f.provider(async (url, init) => {
      if (init?.method === 'POST') {
        const row = await deliveryRow(env.DB, approved.deliveryId);
        expect(row).toMatchObject({ state: 'sending', attempts: 1 });
        expect(JSON.parse(String(init.body))).toMatchObject({
          job: 'J000123',
          taskUuid: f.ids.task,
          staffUuid: f.ids.staff,
          date: '20261212',
          minutes: 2,
        });
        expect(String(init.body)).not.toContain('PRIVATE');
      }
      if (url.pathname.includes('time.api/get')) {
        expect(await deliveryRow(env.DB, approved.deliveryId)).toMatchObject({
          state: 'awaiting_readback',
          remote_time_uuid: f.ids.time,
        });
        expect(
          await env.DB.prepare('SELECT remote_time_uuid FROM xpm_time_receipts WHERE delivery_id=?')
            .bind(approved.deliveryId)
            .first(),
        ).toMatchObject({ remote_time_uuid: f.ids.time });
      }
      return undefined;
    });
    const resolve = vi.fn(async () => f.auth);
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, resolve, { fetcher, clock: () => NOW }),
    ).toMatchObject({ state: 'accepted', remoteTimeUuid: f.ids.time });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    const calls = fetcher.mock.calls.length;
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, resolve, { fetcher }),
    ).toMatchObject({ state: 'accepted' });
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it.each(['lost-response', 'domain-error', 'malformed', 'http-500'] as const)(
    'quarantines %s and never retries POST even on another dispatch',
    async (kind) => {
      const f = await fixture(),
        approved = await f.approve();
      await f.unpause();
      const fetcher = f.provider((_url, init) => {
        if (init?.method !== 'POST') return undefined;
        if (kind === 'lost-response') throw new Error('PRIVATE NETWORK TOKEN');
        if (kind === 'domain-error')
          return json({ status: 'ERROR', errorDescription: 'PRIVATE PROVIDER ERROR' });
        if (kind === 'malformed') return json({ status: 'OK', time: {} });
        return json({}, 500);
      });
      const result = await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher,
        clock: () => NOW,
      });
      expect(result).toMatchObject({ state: 'uncertain', remoteTimeUuid: null });
      expect((await deliveryRow(env.DB, approved.deliveryId)).attempts).toBe(1);
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher,
        clock: () => NOW + 100000,
      });
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      await expect(
        cancelUnsent(f.testEnv, f.actor, { deliveryId: approved.deliveryId, reason: 'Try again' }),
      ).rejects.toHaveProperty('code', 'CONFLICT');
      await expect(f.approve()).rejects.toHaveProperty('code', 'CONFLICT');
      expect(JSON.stringify(await timeStatus(f.testEnv, f.actor))).not.toContain('PRIVATE');
    },
  );

  it('persists POST throttling and keeps the outcome uncertain instead of retrying after the pause', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    let now = NOW;
    const fetcher = f.provider((_url, init) => {
      if (init?.method === 'POST') {
        now += 12000;
        return json({}, 429, { 'Retry-After': '120' });
      }
      return undefined;
    });
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher,
        clock: () => now,
      }),
    ).toMatchObject({ state: 'uncertain', errorCode: 'RATE_LIMIT' });
    expect(
      await env.DB.prepare('SELECT throttle_until FROM xpm_time_control WHERE id=1').first(),
    ).toMatchObject({ throttle_until: NOW + 132000 });
    await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
      fetcher,
      clock: () => NOW + 200000,
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('retains a known receipt when GET fails and settles only by an explicit GET-only reconciliation', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    const fetcher = f.provider((url) =>
      url.pathname.includes('time.api/get') ? json({}, 503) : undefined,
    );
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher,
        clock: () => NOW,
      }),
    ).toMatchObject({ state: 'uncertain', remoteTimeUuid: f.ids.time });
    await setTimePaused(f.testEnv, f.actor, { expectedRevision: f.target.revision, paused: true });
    const readback = f.provider();
    expect(
      await reconcileDelivery(
        f.testEnv,
        f.actor,
        {
          deliveryId: approved.deliveryId,
          remoteTimeUuid: f.ids.time,
          reason: 'Confirmed receipt from recorded attempt',
        },
        async () => f.auth,
        { fetcher: readback, clock: () => NOW + 1 },
      ),
    ).toMatchObject({ state: 'accepted', remoteTimeUuid: f.ids.time });
    expect(readback.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('quarantines canonical field mismatches and exposes only mismatch field names', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    const fetcher = f.provider((url) =>
      url.pathname.includes('time.api/get')
        ? json(f.remoteBody({ minutes: 3, note: 'PRIVATE REMOTE NOTE' }))
        : undefined,
    );
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher,
        clock: () => NOW,
      }),
    ).toMatchObject({ state: 'uncertain', errorCode: 'READBACK_MISMATCH' });
    const row = await env.DB.prepare('SELECT drift_fields_json FROM xpm_time_deliveries WHERE id=?')
      .bind(approved.deliveryId)
      .first<{ drift_fields_json: string }>();
    expect(JSON.parse(row!.drift_fields_json)).toEqual(['minutes', 'note']);
    expect(JSON.stringify(await timeStatus(f.testEnv, f.actor))).not.toContain('PRIVATE REMOTE');
  });
});

describe('XPM delivery ownership and asynchronous fences', () => {
  it('does not assign one provider UUID to two local entries and retains the conflicting receipt', async () => {
    const f = await fixture(),
      first = await f.approve();
    await f.unpause();
    await dispatchDelivery(f.testEnv, f.actor, first, async () => f.auth, {
      fetcher: f.provider(),
      clock: () => NOW,
    });
    const secondEntry = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO time_entries(id,project_id,user_id,work_type,client_id,job_id,notes,client_description,
      start_at,end_at,active_guard,billable,revision,locked_at,segment_root_id,segment_index,created_at,updated_at)
      SELECT ?,project_id,user_id,work_type,client_id,job_id,notes,client_description,start_at,end_at,NULL,billable,revision,locked_at,?,0,created_at,updated_at
      FROM time_entries WHERE id=?`,
    )
      .bind(secondEntry, secondEntry, f.ids.entry)
      .run();
    f.ids.entry = secondEntry;
    const second = await f.approve();
    expect(
      await dispatchDelivery(f.testEnv, f.actor, second, async () => f.auth, {
        fetcher: f.provider(),
        clock: () => NOW,
      }),
    ).toMatchObject({ state: 'uncertain', remoteTimeUuid: null, errorCode: 'REMOTE_OWNED' });
    expect(
      await env.DB.prepare('SELECT remote_time_uuid FROM xpm_time_receipts WHERE delivery_id=?')
        .bind(second.deliveryId)
        .first(),
    ).toMatchObject({ remote_time_uuid: f.ids.time });
    expect(await deliveryRow(env.DB, first.deliveryId)).toMatchObject({
      state: 'accepted',
      remote_time_uuid: f.ids.time,
    });
    await expect(
      reconcileDelivery(
        f.testEnv,
        f.actor,
        { deliveryId: second.deliveryId, remoteTimeUuid: f.ids.time, reason: 'Inspect conflict' },
        async () => f.auth,
        { fetcher: f.provider() },
      ),
    ).rejects.toHaveProperty('code', 'REMOTE_OWNED');
  });

  it('allows one in-flight dispatcher and quarantines an expired POST lease without losing its late receipt', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    const entered = deferred<void>(),
      release = deferred<Response>();
    let now = NOW;
    const fetcher = f.provider((_url, init) => {
      if (init?.method === 'POST') {
        entered.resolve();
        return release.promise;
      }
      return undefined;
    });
    const pending = dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
      fetcher,
      clock: () => now,
    });
    await entered.promise;
    const other = f.provider();
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher: other,
        clock: () => now,
      }),
    ).toMatchObject({ state: 'sending' });
    expect(other).not.toHaveBeenCalled();
    now += 61000;
    expect(await quarantineExpiredDeliveries(f.testEnv, now)).toBeGreaterThanOrEqual(1);
    release.resolve(json(f.remoteBody()));
    expect(await pending).toMatchObject({ state: 'uncertain' });
    const receipts = await env.DB.prepare(
      'SELECT remote_time_uuid FROM xpm_time_receipts WHERE delivery_id=?',
    )
      .bind(approved.deliveryId)
      .all();
    expect(receipts.results).toContainEqual({ remote_time_uuid: f.ids.time });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it.each(['mapping', 'catalogue-generation', 'pause', 'connection', 'disconnect'] as const)(
    'stops a %s change during preflight before any POST',
    async (change) => {
      const f = await fixture(),
        approved = await f.approve();
      await f.unpause();
      let changed = false;
      const fetcher = f.provider(async (url) => {
        if (!changed && url.pathname.endsWith('staff.api/list')) {
          changed = true;
          if (change === 'mapping')
            await env.DB.prepare(
              'UPDATE xpm_time_staff_links SET revision=revision+1 WHERE tenant_id=?',
            )
              .bind(f.ids.tenant)
              .run();
          if (change === 'catalogue-generation')
            await env.DB.prepare(
              'UPDATE xpm_catalogue_control SET generation=generation+1 WHERE id=1',
            ).run();
          if (change === 'pause')
            await env.DB.prepare('UPDATE xpm_time_control SET paused=1 WHERE id=1').run();
          if (change === 'disconnect')
            await env.DB.prepare('UPDATE xpm_connection SET connected=0 WHERE id=1').run();
        }
        return undefined;
      });
      let authCalls = 0;
      const resolve = async () => {
        authCalls++;
        return change === 'connection' && authCalls > 1
          ? { ...f.auth, connectionRevision: 2 }
          : f.auth;
      };
      expect(
        await dispatchDelivery(f.testEnv, f.actor, approved, resolve, {
          fetcher,
          clock: () => NOW,
        }),
      ).toMatchObject({ state: 'blocked' });
      expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
      expect((await deliveryRow(env.DB, approved.deliveryId)).attempts).toBe(0);
    },
  );

  it('retains receipt evidence but does not accept a response after target replacement', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    const fetcher = f.provider(async (_url, init) => {
      if (init?.method === 'POST')
        await env.DB.prepare(
          'UPDATE xpm_time_control SET revision=revision+1,paused=1 WHERE id=1',
        ).run();
      return undefined;
    });
    expect(
      await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
        fetcher,
        clock: () => NOW,
      }),
    ).toMatchObject({
      state: 'uncertain',
      remoteTimeUuid: f.ids.time,
      errorCode: 'CONNECTION_CHANGED',
    });
    expect(fetcher.mock.calls.some(([input]) => String(input).includes('time.api/get'))).toBe(
      false,
    );
  });

  it('rejects readback against a different practice without a provider request', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
      fetcher: f.provider((_url, init) => (init?.method === 'POST' ? json({}, 500) : undefined)),
      clock: () => NOW,
    });
    const fetcher = f.provider();
    await expect(
      reconcileDelivery(
        f.testEnv,
        f.actor,
        { deliveryId: approved.deliveryId, remoteTimeUuid: f.ids.time, reason: 'Review' },
        async () => ({ ...f.auth, tenantId: crypto.randomUUID() }),
        { fetcher },
      ),
    ).rejects.toHaveProperty('code', 'CONNECTION_CHANGED');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('recovers the immutable original approval after a newer catalogue and same-practice OAuth reconnect', async () => {
    const f = await fixture(),
      approved = await f.approve();
    await f.unpause();
    await dispatchDelivery(f.testEnv, f.actor, approved, async () => f.auth, {
      fetcher: f.provider((url) =>
        url.pathname.includes('time.api/get') ? json({}, 503) : undefined,
      ),
      clock: () => NOW,
    });
    await env.DB.batch([
      env.DB.prepare('UPDATE xpm_catalogue_control SET generation=generation+1 WHERE id=1'),
      env.DB.prepare('UPDATE xpm_time_control SET revision=revision+1,paused=1 WHERE id=1'),
      env.DB.prepare('UPDATE xpm_connection SET connection_revision=2 WHERE id=1'),
    ]);
    const fetcher = f.provider();
    expect(
      await reconcileDelivery(
        f.testEnv,
        f.actor,
        {
          deliveryId: approved.deliveryId,
          remoteTimeUuid: f.ids.time,
          reason: 'Review original receipt after reconnect',
        },
        async () => ({ ...f.auth, connectionRevision: 2 }),
        { fetcher, clock: () => NOW + 1 },
      ),
    ).toMatchObject({ state: 'accepted', remoteTimeUuid: f.ids.time });
    expect(
      await env.DB.prepare('SELECT acceptance_mode FROM xpm_time_deliveries WHERE id=?')
        .bind(approved.deliveryId)
        .first(),
    ).toMatchObject({ acceptance_mode: 'manual-reconciliation' });
    expect(fetcher.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });
});
