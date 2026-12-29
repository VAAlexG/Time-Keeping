import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { D1TimeStore } from '../server/d1-store';
import { syncFromFyi } from '../server/catalog-sync';
import { encrypt } from '../server/xero/crypto';
import { XPM_SCOPES } from '../server/xpm/types';
import { XPM_READ_SCOPES } from '../server/xpm-read/types';
import { groupOptions, readGroups } from '../server/xpm-groups/runtime';
import { fetchXpmCatalogue } from '../server/xpm-catalogue/catalogue';
import { catalogueReconciliation } from '../server/xpm-catalogue/reconciliation';
import type { CatalogueEnv, CataloguePreview } from '../server/xpm-catalogue/runtime-types';
import {
  catalogueItems,
  catalogueStatus,
  localCatalogueItems,
  previewCatalogue,
  promoteCatalogue,
  saveCatalogueMappings,
  stageCatalogue,
} from '../server/xpm-catalogue/runtime';
import { catalogueSource, requireLegacyCatalogueSource } from '../server/xpm-catalogue/source';
import {
  assertCurrentXpmSelection,
  getXpmCatalogueSelection,
} from '../server/xpm-catalogue/selection';
import { xpmCatalogueRoutes } from '../worker/xpm-catalogue-routes';
import type { User } from '../server/types';

const NOW = Date.parse('2026-12-12T01:00:00Z');
const TENANT = '10000000-0000-4000-8000-000000000071';
const OTHER_TENANT = '10000000-0000-4000-8000-000000000072';
const CONNECTION = '20000000-0000-4000-8000-000000000071';
const CLIENT = '30000000-0000-4000-8000-000000000071';
const CLIENT_B = '30000000-0000-4000-8000-000000000072';
const JOB = '40000000-0000-4000-8000-000000000071';
const LOCAL_CLIENT = '50000000-0000-4000-8000-000000000071';
const LOCAL_CLIENT_B = '50000000-0000-4000-8000-000000000072';
const LOCAL_JOB = '60000000-0000-4000-8000-000000000071';
const LOCAL_JOB_B = '60000000-0000-4000-8000-000000000072';
const actor = {
  id: '70000000-0000-4000-8000-000000000071',
  email: 'catalogue-admin@example.test',
  role: 'admin',
};
const key = btoa('01234567890123456789012345678901'); // Synthetic test key only.
const bindings = (overrides: Partial<CatalogueEnv> = {}): CatalogueEnv => ({
  DB: env.DB,
  XPM_ENABLED: 'true',
  XPM_CATALOGUE_ENABLED: 'true',
  XPM_CLIENT_ID: 'catalogue-fixture',
  XPM_CLIENT_SECRET: 'catalogue-fixture-secret',
  XPM_REDIRECT_URI: 'https://runtime.example.test/api/xpm/oauth/callback',
  XPM_TOKEN_KEY: key,
  ...overrides,
});
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
const client = (uuid = CLIENT, name = 'XPM client') => ({
  uuid,
  name,
  clientCode: 'XPM',
  exportCode: '',
  isArchived: 'No',
  isDeleted: 'No',
});
const job = (uuid = JOB, parent = CLIENT, id = 'J000159') => ({
  uuid,
  id,
  name: 'XPM job',
  state: 'Current custom state',
  client: { uuid: parent, name: 'XPM client' },
});
function provider(
  clients: unknown[] = [client()],
  jobs: unknown[] = [job()],
  hook?: (url: URL) => Promise<Response | undefined> | Response | undefined,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' });
    const overridden = await hook?.(url);
    if (overridden) return overridden;
    if (url.pathname === '/connections')
      return json([
        {
          id: CONNECTION,
          tenantId: TENANT,
          tenantType: 'PRACTICEMANAGER',
          tenantName: 'Synthetic practice',
        },
      ]);
    expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(TENANT);
    if (url.pathname.endsWith('client.api/paged-list'))
      return json({
        status: 'OK',
        clients,
        pagination: {
          links: {
            first: 'https://api.xero.com/practicemanager/3.1/client.api/paged-list?pageSize=200',
          },
        },
      });
    if (url.pathname.endsWith('job.api/current')) return json({ status: 'OK', jobs });
    throw new Error('Unexpected fixture request');
  });
}
async function stage(fetcher: typeof fetch = provider(), generation = 0) {
  return stageCatalogue(
    bindings(),
    actor,
    { tenantId: TENANT, expectedConnectionRevision: 7, expectedGeneration: generation },
    fetcher,
    () => NOW,
  );
}
async function createPlan(fetcher: typeof fetch = provider()) {
  const run = await stage(fetcher);
  const saved = await saveCatalogueMappings(
    bindings(),
    actor,
    run.id,
    {
      expectedReviewRevision: 0,
      mappings: [
        { kind: 'client', xpmUuid: CLIENT, action: 'create' },
        { kind: 'job', xpmUuid: JOB, action: 'create' },
      ],
    },
    NOW,
  );
  const preview = await previewCatalogue(
    bindings(),
    actor,
    run.id,
    { expectedReviewRevision: saved.reviewRevision },
    NOW,
  );
  return { run, saved, preview };
}
async function applyNew() {
  const planned = await createPlan();
  const result = await promoteCatalogue(bindings(), actor, planned.run.id, planned.preview, NOW);
  return { ...planned, result };
}
async function localClient(id = LOCAL_CLIENT, name = 'Original client') {
  await env.DB.prepare(
    `INSERT INTO clients(id,external_id,source,name,client_code,export_code,manager_name,partner_name,active,created_at,updated_at,synced_at)
    VALUES(?,?,'fyi',?,'OLD','LEGACY','Manager fixture','Partner fixture',1,?,?,?)`,
  )
    .bind(id, `fyi:${id}`, name, NOW - 1000, NOW - 1000, NOW - 1000)
    .run();
}
async function localJob(id = LOCAL_JOB, parent = LOCAL_CLIENT) {
  await env.DB.prepare(
    `INSERT INTO jobs(id,external_id,client_id,source,name,job_code,status,active,default_billable,created_at,updated_at,synced_at)
    VALUES(?,?,?,'fyi','Original job','OLD-JOB','Legacy state',1,0,?,?,?)`,
  )
    .bind(id, `fyi:${id}`, parent, NOW - 1000, NOW - 1000, NOW - 1000)
    .run();
}
async function existingPlan() {
  const run = await stage();
  const saved = await saveCatalogueMappings(
    bindings(),
    actor,
    run.id,
    {
      expectedReviewRevision: 0,
      mappings: [
        { kind: 'client', xpmUuid: CLIENT, action: 'link', localId: LOCAL_CLIENT },
        { kind: 'job', xpmUuid: JOB, action: 'link', localId: LOCAL_JOB },
      ],
    },
    NOW,
  );
  return { run, saved };
}

type ProjectsState =
  | 'queued'
  | 'leased'
  | 'retry_wait'
  | 'provider_accepted'
  | 'failed'
  | 'needs_attention'
  | 'cancelled';
async function projectsFixture(
  options: {
    state?: ProjectsState;
    attempts?: number;
    firstAttemptAt?: number | null;
    leaseToken?: string | null;
    leaseUntil?: number;
    remoteId?: string | null;
    lastError?: string | null;
    insert?: boolean;
  } = {},
) {
  const localId = crypto.randomUUID();
  await localClient(localId, 'Historical Projects client');
  const store = new D1TimeStore(env.DB);
  const user = await store.upsertUser({
    accessSubject: localId,
    email: `${localId}@example.test`,
    displayName: 'Synthetic employee',
    role: 'employee',
  });
  const startAt = new Date();
  const entry = await store.createEntry(user.id, {
    workType: 'client',
    clientId: localId,
    billable: true,
    notes: '',
    startAt,
    endAt: new Date(startAt.getTime() + 90000),
  });
  const approval = crypto.randomUUID(),
    item = crypto.randomUUID(),
    id = crypto.randomUUID(),
    project = crypto.randomUUID(),
    task = crypto.randomUUID(),
    remoteUser = crypto.randomUUID(),
    idempotency = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      'UPDATE xero_projects_connection SET tenant_id=?,mapping_revision=1,paused=0 WHERE id=1',
    ).bind(TENANT),
    env.DB.prepare('INSERT INTO xero_projects_client_links VALUES(?,?,?,?,1,?,?)').bind(
      TENANT,
      localId,
      crypto.randomUUID(),
      'Historical client',
      actor.id,
      NOW,
    ),
    env.DB.prepare('INSERT INTO xero_projects_user_links VALUES(?,?,?,?,1,?,?)').bind(
      TENANT,
      user.id,
      remoteUser,
      user.email,
      actor.id,
      NOW,
    ),
    ...[
      ['project', project, ''],
      ['task', task, project],
      ['user', remoteUser, ''],
    ].map(([kind, resource, parent]) =>
      env.DB.prepare('INSERT INTO xero_projects_catalog VALUES(?,?,?,?,?,1,?,1)').bind(
        TENANT,
        kind,
        resource,
        parent,
        '{}',
        NOW,
      ),
    ),
    env.DB.prepare(
      `INSERT INTO xero_projects_entry_selections VALUES(?,?,?,?,'Project','Task','TIME','AUD',1,1,1,1,?,?)`,
    ).bind(entry.id, TENANT, project, task, user.id, NOW),
    env.DB.prepare(
      `INSERT INTO xero_projects_approvals(id,tenant_id,state,preview_hash,snapshot_json,warnings_json,approved_by_user_id,approved_by_email,approved_at)
      VALUES(?,?,'approved','hash','{}','[]',?,?,?)`,
    ).bind(approval, TENANT, actor.id, actor.email, NOW),
    env.DB.prepare(
      `INSERT INTO xero_projects_approval_items
      (id,approval_id,tenant_id,entry_id,source_revision,selection_revision,client_id,client_link_revision,user_id,user_link_revision,
       project_id,task_id,xero_user_id,project_catalogue_revision,task_catalogue_revision,user_catalogue_revision,source_snapshot_json,
       mapping_revision,mapping_snapshot_json,exact_duration_ms,rounded_minutes,rounding_delta_seconds,payload_json,payload_hash,idempotency_key,created_at)
      VALUES(?,?,?,?,?,1,?,1,?,1,?,?,?,1,1,1,'{"lineageDurationBeforeMs":0}',1,'{}',90000,2,30,'{}','hash',?,?)`,
    ).bind(
      item,
      approval,
      TENANT,
      entry.id,
      entry.revision,
      localId,
      user.id,
      project,
      task,
      remoteUser,
      idempotency,
      NOW,
    ),
  ]);
  const state = options.state ?? 'queued',
    attempts = options.attempts ?? 0;
  const insert = env.DB.prepare(
    `INSERT INTO xero_projects_upload_outbox
    (id,approval_item_id,approval_id,tenant_id,project_id,entry_id,payload_json,payload_hash,idempotency_key,state,
     attempts,first_attempt_at,next_attempt_at,lease_token,lease_until,remote_time_entry_id,last_error_code,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'{}','hash',?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(
    id,
    item,
    approval,
    TENANT,
    project,
    entry.id,
    idempotency,
    state,
    attempts,
    options.firstAttemptAt === undefined ? (attempts ? NOW : null) : options.firstAttemptAt,
    NOW,
    options.leaseToken ?? null,
    options.leaseUntil ?? 0,
    options.remoteId === undefined
      ? state === 'provider_accepted'
        ? crypto.randomUUID()
        : null
      : options.remoteId,
    options.lastError ?? null,
    NOW,
    NOW,
  );
  if (options.insert !== false) await insert.run();
  return { id, entry, approval, item, insert };
}
function claimProjects(id: string) {
  // Models a scheduler which read the old connection before promotion. The
  // actual claim must still be rejected by the database after that promotion.
  return env.DB.prepare(
    `UPDATE xero_projects_upload_outbox SET state='leased',attempts=attempts+1,
    first_attempt_at=COALESCE(first_attempt_at,?),lease_token=?,lease_until=?,updated_at=?
    WHERE id=? AND state IN ('queued','retry_wait') AND lease_until<=? RETURNING id`,
  ).bind(NOW, crypto.randomUUID(), NOW + 60000, NOW, id, NOW);
}

beforeEach(async () => {
  await env.DB.prepare('INSERT OR IGNORE INTO xpm_catalogue_control(id) VALUES(1)').run();
  await env.DB.prepare(
    "UPDATE xpm_catalogue_control SET source='legacy',tenant_id=NULL,generation=0,active_run_id=NULL,collection_run_id=NULL,collection_lease_until=0,promotion_run_id=NULL,local_revision=0 WHERE id=1",
  ).run();
  await env.DB.batch([
    ...[
      'xpm_catalogue_events',
      'xpm_catalogue_job_links',
      'xpm_catalogue_client_links',
      'xpm_catalogue_decisions',
      'xpm_catalogue_items',
      'xpm_catalogue_runs',
      'sync_runs',
      'xero_projects_upload_outbox',
      'xero_projects_approval_items',
      'xero_projects_approvals',
      'xero_projects_entry_selections',
      'xero_projects_user_links',
      'xero_projects_catalog',
      'xero_projects_client_links',
      'time_entries',
      'jobs',
      'clients',
      'projects',
      'xpm_connection',
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare('INSERT INTO xpm_connection(id) VALUES(1)'),
    env.DB.prepare('UPDATE xero_projects_connection SET paused=1 WHERE id=1'),
  ]);
  await seedConnection(XPM_SCOPES);
});

async function seedConnection(scopes: readonly string[]) {
  const tokens = await encrypt(
    {
      access_token: 'catalogue-access-fixture',
      refresh_token: 'catalogue-refresh-fixture',
      scope: scopes.join(' '),
      scopeEvidence: 'token_response',
    },
    key,
    `timekeeper:xpm:tenant:${TENANT}:v1`,
  );
  await env.DB.prepare(
    `UPDATE xpm_connection SET tenant_id=?,connection_id=?,connected=1,encrypted_tokens=?,scopes_json=?,expires_at=?,connection_revision=7,token_revision=3 WHERE id=1`,
  )
    .bind(TENANT, CONNECTION, tokens, JSON.stringify(scopes), NOW + 3600000)
    .run();
}
afterEach(() => vi.unstubAllGlobals());

describe('complete XPM runtime staging', () => {
  it('stages real validated minimum fields without changing the local catalogue or source', async () => {
    await localClient();
    const before = await env.DB.prepare('SELECT * FROM clients').all();
    const fetcher = provider(),
      run = await stage(fetcher);
    expect(run).toMatchObject({
      state: 'staged',
      clientCount: 1,
      jobCount: 1,
      resolvedCount: 0,
      reviewRevision: 0,
      connectionRevision: 7,
    });
    expect((await env.DB.prepare('SELECT * FROM clients').all()).results).toEqual(before.results);
    expect(await catalogueSource(env.DB)).toMatchObject({
      source: 'legacy',
      generation: 0,
      collection_run_id: null,
      promotion_run_id: null,
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(
      (await catalogueItems(bindings(), actor, run.id, { kind: 'job' })).items[0],
    ).toMatchObject({
      xpmUuid: JOB,
      parentUuid: CLIENT,
      data: { jobUuid: JOB, jobNumber: 'J000159' },
      decision: null,
    });
    expect(JSON.stringify(await catalogueStatus(bindings(), actor))).not.toMatch(
      /catalogue-access-fixture|catalogue-refresh-fixture|encrypted_tokens/,
    );
  });

  it('keeps the narrow transport scope policy by default and requires an explicit runtime profile', async () => {
    const auth = {
      token: 'fixture',
      tenantId: TENANT,
      connectionId: CONNECTION,
      connectionRevision: 7,
      scopes: [...XPM_SCOPES],
    };
    const remote = provider();
    await expect(fetchXpmCatalogue(auth, { fetcher: remote })).rejects.toMatchObject({
      code: 'SCOPE',
    });
    expect(remote).not.toHaveBeenCalled();
    await expect(
      fetchXpmCatalogue({ ...auth, scopeProfile: 'runtime' }, { fetcher: remote }),
    ).resolves.toMatchObject({ endpointTraversalComplete: true });
  });

  it('is default off and denies non-admin stages before provider calls', async () => {
    const remote = provider();
    const input = { tenantId: TENANT, expectedConnectionRevision: 7, expectedGeneration: 0 };
    await expect(
      stageCatalogue(
        bindings({ XPM_CATALOGUE_ENABLED: undefined }),
        actor,
        input,
        remote,
        () => NOW,
      ),
    ).rejects.toMatchObject({ code: 'CATALOGUE_DISABLED' });
    await expect(
      stageCatalogue(bindings(), { ...actor, role: 'employee' }, input, remote, () => NOW),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(remote).not.toHaveBeenCalled();
  });

  it('does not persist partial rows or release someone else’s lease when the connection changes between reads', async () => {
    const remote = provider(undefined, undefined, async (url) => {
      if (url.pathname.endsWith('client.api/paged-list'))
        await env.DB.prepare('UPDATE xpm_connection SET connection_revision=8 WHERE id=1').run();
      return undefined;
    });
    await expect(stage(remote)).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_items').first()).toEqual({
      n: 0,
    });
    expect(await env.DB.prepare('SELECT state,error_code FROM xpm_catalogue_runs').first()).toEqual(
      { state: 'failed', error_code: 'CONNECTION_CHANGED' },
    );
  });

  it('rejects a revoked practice before reading clients or jobs', async () => {
    const remote = provider(undefined, undefined, (url) =>
      url.pathname === '/connections' ? json([]) : undefined,
    );
    await expect(stage(remote)).rejects.toMatchObject({ code: 'PRACTICE_REVOKED' });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare('SELECT reconnect_required FROM xpm_connection').first()).toEqual({
      reconnect_required: 1,
    });
  });

  it('cancels an invalid connection-response stream and does not retain a partial stage', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html>'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const remote = provider(undefined, undefined, (url) =>
      url.pathname === '/connections'
        ? new Response(stream, { headers: { 'Content-Type': 'text/html' } })
        : undefined,
    );
    await expect(stage(remote)).rejects.toMatchObject({ code: 'RESPONSE' });
    expect(cancelled).toBe(true);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_items').first()).toEqual({
      n: 0,
    });
  });

  it('persists a resource 429 pause and blocks a repeat stage without provider calls', async () => {
    const remote = provider(undefined, undefined, (url) =>
      url.pathname.endsWith('client.api/paged-list')
        ? json({}, 429, { 'Retry-After': '120' })
        : undefined,
    );
    await expect(stage(remote)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 120,
    });
    expect(await env.DB.prepare('SELECT throttle_until FROM xpm_connection').first()).toEqual({
      throttle_until: NOW + 120000,
    });
    const retry = provider();
    await expect(stage(retry)).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    expect(retry).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_items').first()).toEqual({
      n: 0,
    });
  });

  it('fails a successful HTTP envelope with invalid jobs without retaining the earlier client page', async () => {
    await expect(stage(provider(undefined, [{ id: 'J000159' }]))).rejects.toHaveProperty('code');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_items').first()).toEqual({
      n: 0,
    });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
  });

  it('does not silently truncate names to fit the existing local schema', async () => {
    await expect(stage(provider([client(CLIENT, 'x'.repeat(241))]))).rejects.toMatchObject({
      code: 'CATALOGUE_LOCAL_SHAPE',
    });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_items').first()).toEqual({
      n: 0,
    });
  });

  it('rejects an overlapping collection lease and a different practice after source activation', async () => {
    await env.DB.prepare(
      'UPDATE xpm_catalogue_control SET collection_run_id=?,collection_lease_until=? WHERE id=1',
    )
      .bind('other-run', NOW + 10000)
      .run();
    const remote = provider();
    await expect(stage(remote)).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
    expect(remote).not.toHaveBeenCalled();
    await env.DB.prepare(
      "UPDATE xpm_catalogue_control SET source='xpm',tenant_id=?,collection_run_id=NULL,collection_lease_until=0 WHERE id=1",
    )
      .bind(OTHER_TENANT)
      .run();
    await expect(stage(remote)).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
    expect(remote).not.toHaveBeenCalled();
  });
});

describe('explicit mapping review and atomic source promotion', () => {
  it('requires all mappings and refuses an empty-source cutover', async () => {
    const run = await stage();
    await expect(
      previewCatalogue(bindings(), actor, run.id, { expectedReviewRevision: 0 }, NOW),
    ).rejects.toMatchObject({ code: 'CATALOGUE_UNRESOLVED' });
    const empty = await stage(provider([], []));
    await expect(
      previewCatalogue(bindings(), actor, empty.id, { expectedReviewRevision: 0 }, NOW),
    ).rejects.toMatchObject({ code: 'CATALOGUE_EMPTY' });
    expect((await catalogueSource(env.DB)).source).toBe('legacy');
  });

  it('creates namespaced identities only after explicit review and applies once', async () => {
    const { run, preview } = await createPlan();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
    expect(preview.counts).toEqual({
      clientsCreated: 1,
      clientsUpdated: 0,
      jobsCreated: 1,
      jobsUpdated: 0,
      clientsArchived: 0,
      jobsArchived: 0,
    });
    const result = await promoteCatalogue(bindings(), actor, run.id, preview, NOW);
    expect(result).toMatchObject({ source: 'xpm', generation: 1, alreadyApplied: false });
    const created = await env.DB.prepare('SELECT id,external_id,source FROM clients').first<{
      id: string;
      external_id: string;
      source: string;
    }>();
    expect(created).toMatchObject({
      external_id: `xpm:${TENANT}:client:${CLIENT}`,
      source: 'xero',
    });
    expect(created!.id).not.toBe(CLIENT);
    expect(
      await env.DB.prepare(
        'SELECT tenant_id,client_uuid,client_id FROM xpm_catalogue_client_links',
      ).first(),
    ).toEqual({ tenant_id: TENANT, client_uuid: CLIENT, client_id: created!.id });
    expect(await catalogueSource(env.DB)).toMatchObject({
      source: 'xpm',
      generation: 1,
      active_run_id: run.id,
      promotion_run_id: null,
    });
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).resolves.toMatchObject({
      alreadyApplied: true,
      generation: 1,
    });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM xpm_catalogue_events WHERE action='catalogue_promoted'",
      ).first(),
    ).toEqual({ n: 1 });
  });

  it('preserves local IDs, provenance, billable defaults, entry snapshots and existing Projects links', async () => {
    await localClient();
    await localJob();
    await env.DB.prepare(
      "INSERT INTO projects VALUES('fixture-project','Historical label','historical label',?)",
    )
      .bind(NOW)
      .run();
    await env.DB.prepare(
      `INSERT INTO time_entries(id,project_id,notes,start_at,end_at,created_at,updated_at,work_type,client_id,job_id,client_name_snapshot,client_external_id_snapshot,job_name_snapshot,job_external_id_snapshot)
      VALUES('fixture-entry','fixture-project','Preserve this',strftime('%s','now')*1000+3600000,strftime('%s','now')*1000+7200000,?,?,'client',?,?,'Historical client','fyi:historical-client','Historical job','fyi:historical-job')`,
    )
      .bind(NOW, NOW, LOCAL_CLIENT, LOCAL_JOB)
      .run();
    await env.DB.prepare('INSERT INTO xero_projects_client_links VALUES(?,?,?,?,?,?,?)')
      .bind(
        OTHER_TENANT,
        LOCAL_CLIENT,
        'existing-projects-contact',
        'Historical contact',
        4,
        actor.id,
        NOW - 2000,
      )
      .run();
    const entryBefore = await env.DB.prepare('SELECT * FROM time_entries').first();
    const projectsBefore = await env.DB.prepare('SELECT * FROM xero_projects_client_links').first();
    const { run, saved } = await existingPlan();
    const preview = await previewCatalogue(
      bindings(),
      actor,
      run.id,
      { expectedReviewRevision: saved.reviewRevision },
      NOW,
    );
    await promoteCatalogue(bindings(), actor, run.id, preview, NOW);
    expect(
      await env.DB.prepare(
        'SELECT id,external_id,source,name,manager_name,created_at FROM clients',
      ).first(),
    ).toEqual({
      id: LOCAL_CLIENT,
      external_id: `fyi:${LOCAL_CLIENT}`,
      source: 'fyi',
      name: 'XPM client',
      manager_name: 'Manager fixture',
      created_at: NOW - 1000,
    });
    expect(
      await env.DB.prepare(
        'SELECT id,client_id,external_id,source,job_code,default_billable,created_at FROM jobs',
      ).first(),
    ).toEqual({
      id: LOCAL_JOB,
      client_id: LOCAL_CLIENT,
      external_id: `fyi:${LOCAL_JOB}`,
      source: 'fyi',
      job_code: 'J000159',
      default_billable: 0,
      created_at: NOW - 1000,
    });
    expect(await env.DB.prepare('SELECT * FROM time_entries').first()).toEqual(entryBefore);
    expect(await env.DB.prepare('SELECT * FROM xero_projects_client_links').first()).toEqual(
      projectsBefore,
    );
  });

  it('rejects a job mapped to a local job belonging to another client', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B);
    await localJob(LOCAL_JOB, LOCAL_CLIENT_B);
    const { run, saved } = await existingPlan();
    await expect(
      previewCatalogue(
        bindings(),
        actor,
        run.id,
        { expectedReviewRevision: saved.reviewRevision },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CATALOGUE_MAPPING_CONFLICT' });
    expect(
      await env.DB.prepare('SELECT client_id FROM jobs WHERE id=?').bind(LOCAL_JOB).first(),
    ).toEqual({ client_id: LOCAL_CLIENT_B });
  });

  it('rejects two remote identities mapped onto the same local client', async () => {
    await localClient();
    const run = await stage(provider([client(), client(CLIENT_B)], []));
    await expect(
      saveCatalogueMappings(
        bindings(),
        actor,
        run.id,
        {
          expectedReviewRevision: 0,
          mappings: [
            { kind: 'client', xpmUuid: CLIENT, action: 'link', localId: LOCAL_CLIENT },
            { kind: 'client', xpmUuid: CLIENT_B, action: 'link', localId: LOCAL_CLIENT },
          ],
        },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_decisions').first(),
    ).toEqual({ n: 0 });
  });

  it('detects local changes after mapping and again after preview', async () => {
    await localClient();
    await localJob();
    const { run, saved } = await existingPlan();
    await env.DB.prepare("UPDATE clients SET name='Changed during review' WHERE id=?")
      .bind(LOCAL_CLIENT)
      .run();
    await expect(
      previewCatalogue(
        bindings(),
        actor,
        run.id,
        { expectedReviewRevision: saved.reviewRevision },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CATALOGUE_MAPPING_CONFLICT' });
    const refreshed = await saveCatalogueMappings(
      bindings(),
      actor,
      run.id,
      {
        expectedReviewRevision: saved.reviewRevision,
        mappings: [{ kind: 'client', xpmUuid: CLIENT, action: 'link', localId: LOCAL_CLIENT }],
      },
      NOW,
    );
    const preview = await previewCatalogue(
      bindings(),
      actor,
      run.id,
      { expectedReviewRevision: refreshed.reviewRevision },
      NOW,
    );
    await new D1TimeStore(env.DB).setJobBillableDefault(LOCAL_JOB, true);
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).rejects.toMatchObject({
      code: 'CATALOGUE_REVIEW_CHANGED',
    });
    expect((await catalogueSource(env.DB)).source).toBe('legacy');
  });

  it('fences a changed connection, stale preview and stale snapshot', async () => {
    const { run, preview } = await createPlan();
    await expect(
      promoteCatalogue(bindings(), actor, run.id, preview, NOW + 600000),
    ).rejects.toMatchObject({ code: 'CATALOGUE_EXPIRED' });
    await expect(
      previewCatalogue(bindings(), actor, run.id, { expectedReviewRevision: 1 }, NOW + 86400000),
    ).rejects.toMatchObject({ code: 'CATALOGUE_EXPIRED' });
    await env.DB.prepare('UPDATE xpm_connection SET connection_revision=8 WHERE id=1').run();
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).rejects.toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
  });

  it('blocks a running legacy import both before preview and if it starts after preview', async () => {
    const { run, preview } = await createPlan();
    const store = new D1TimeStore(env.DB);
    const sync = await store.beginSync('fyi', 'manual');
    await expect(
      previewCatalogue(bindings(), actor, run.id, { expectedReviewRevision: 1 }, NOW),
    ).rejects.toMatchObject({ code: 'LEGACY_SYNC_RUNNING' });
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).rejects.toMatchObject({
      code: 'LEGACY_SYNC_RUNNING',
    });
    await store.failSync(sync, 'Synthetic completion');
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).resolves.toMatchObject({
      generation: 1,
    });
  });

  it('rolls back client inserts, crosswalks, marker and source switch when a later job write fails', async () => {
    const { run, preview } = await createPlan();
    await env.DB.exec(
      "CREATE TRIGGER catalogue_fixture_failure BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'fixture failure'); END;",
    );
    try {
      await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).rejects.toMatchObject(
        { code: 'CATALOGUE_CONFLICT' },
      );
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
      expect(
        await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_client_links').first(),
      ).toEqual({ n: 0 });
      expect(await catalogueSource(env.DB)).toMatchObject({
        source: 'legacy',
        generation: 0,
        promotion_run_id: null,
      });
      expect(
        await env.DB.prepare('SELECT state FROM xpm_catalogue_runs WHERE id=?')
          .bind(run.id)
          .first(),
      ).toEqual({ state: 'reviewed' });
    } finally {
      await env.DB.exec('DROP TRIGGER catalogue_fixture_failure;');
    }
  });

  it('does not silently bypass the transaction assertion when the guard row is missing', async () => {
    const { run, preview } = await createPlan();
    await env.DB.prepare('DELETE FROM xpm_catalogue_guard').run();
    await env.DB.prepare('UPDATE xpm_catalogue_control SET generation=1 WHERE id=1').run();
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).rejects.toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
    const next = provider();
    await expect(stage(next, 0)).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
    expect(next).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
  });
});

describe('atomic Projects-to-XPM dispatch cutover', () => {
  it.each<{
    label: string;
    state: ProjectsState;
    attempts: number;
    leaseToken?: string;
    leaseUntil?: number;
    remoteId?: string;
  }>([
    { label: 'live lease', state: 'leased', attempts: 1, leaseToken: 'live', leaseUntil: NOW + 1 },
    {
      label: 'expired lease',
      state: 'leased',
      attempts: 1,
      leaseToken: 'old',
      leaseUntil: NOW - 1,
    },
    { label: 'uncertain attempt', state: 'needs_attention', attempts: 1 },
    { label: 'attempted retry', state: 'retry_wait', attempts: 1 },
    { label: 'attempted failure', state: 'failed', attempts: 1 },
    { label: 'unproved cancellation', state: 'cancelled', attempts: 1 },
    { label: 'accepted without receipt', state: 'provider_accepted', attempts: 1 },
    { label: 'queued after attempt', state: 'queued', attempts: 1 },
    {
      label: 'receipt with retained lease',
      state: 'provider_accepted',
      attempts: 1,
      remoteId: '90000000-0000-4000-8000-000000000071',
      leaseToken: 'retained',
    },
  ])('blocks promotion for $label, including the database source transition', async (input) => {
    const old = await projectsFixture();
    const { run, preview } = await createPlan();
    await env.DB.prepare(
      `UPDATE xero_projects_upload_outbox SET state=?,attempts=?,first_attempt_at=?,
      lease_token=?,lease_until=?,remote_time_entry_id=? WHERE id=?`,
    )
      .bind(
        input.state,
        input.attempts,
        NOW,
        input.leaseToken ?? null,
        input.leaseUntil ?? 0,
        input.remoteId ?? null,
        old.id,
      )
      .run();
    await expect(
      previewCatalogue(bindings(), actor, run.id, { expectedReviewRevision: 1 }, NOW),
    ).rejects.toMatchObject({ code: 'PROJECTS_DELIVERY_UNRESOLVED' });
    await expect(promoteCatalogue(bindings(), actor, run.id, preview, NOW)).rejects.toMatchObject({
      code: 'PROJECTS_DELIVERY_UNRESOLVED',
    });
    await expect(
      env.DB.prepare("UPDATE xpm_catalogue_control SET source='xpm',tenant_id=? WHERE id=1")
        .bind(TENANT)
        .run(),
    ).rejects.toThrow('XPM_PROJECTS_UNRESOLVED');
    expect(await catalogueSource(env.DB)).toMatchObject({ source: 'legacy', generation: 0 });
    expect(
      await env.DB.prepare('SELECT paused FROM xero_projects_connection WHERE id=1').first(),
    ).toEqual({ paused: 0 });
  });

  it('pauses Projects atomically while preserving unsent, accepted and proven-no-write history', async () => {
    await projectsFixture();
    await projectsFixture({ state: 'provider_accepted', attempts: 1 });
    await projectsFixture({
      state: 'cancelled',
      attempts: 1,
      lastError: 'REVIEW_REQUIRED_NO_WRITE',
    });
    const before = await env.DB.prepare(
      'SELECT * FROM xero_projects_upload_outbox ORDER BY id',
    ).all();
    const approvals = await env.DB.prepare(
      'SELECT * FROM xero_projects_approvals ORDER BY id',
    ).all();
    await applyNew();
    expect(
      await env.DB.prepare('SELECT * FROM xero_projects_upload_outbox ORDER BY id').all(),
    ).toMatchObject({ results: before.results });
    expect(
      await env.DB.prepare('SELECT * FROM xero_projects_approvals ORDER BY id').all(),
    ).toMatchObject({ results: approvals.results });
    expect(
      await env.DB.prepare('SELECT paused FROM xero_projects_connection WHERE id=1').first(),
    ).toEqual({ paused: 1 });
    await expect(
      env.DB.prepare('UPDATE xero_projects_connection SET paused=0 WHERE id=1').run(),
    ).rejects.toThrow('CATALOGUE_SOURCE_LOCKED');
  });

  it('rejects promotion when a Projects claim commits after preflight but before the promotion batch', async () => {
    const old = await projectsFixture();
    const { run, preview } = await createPlan();
    let claimed = false;
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            expect(claimed).toBe(false);
            claimed = true;
            expect(await claimProjects(old.id).first()).toEqual({ id: old.id });
            return env.DB.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(
      promoteCatalogue(bindings({ DB: db }), actor, run.id, preview, NOW),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
    expect(claimed).toBe(true);
    expect(await catalogueSource(env.DB)).toMatchObject({
      source: 'legacy',
      generation: 0,
      promotion_run_id: null,
    });
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_client_links').first(),
    ).toEqual({ n: 0 });
    expect(
      await env.DB.prepare('SELECT paused FROM xero_projects_connection WHERE id=1').first(),
    ).toEqual({ paused: 0 });
    expect(
      await env.DB.prepare('SELECT state FROM xpm_catalogue_runs WHERE id=?').bind(run.id).first(),
    ).toEqual({ state: 'reviewed' });
  });

  it('rejects a stale prepared claim after promotion and rolls back the whole claimant batch', async () => {
    const old = await projectsFixture();
    const staleClaim = claimProjects(old.id);
    const before = await env.DB.prepare('SELECT * FROM xero_projects_upload_outbox WHERE id=?')
      .bind(old.id)
      .first();
    await applyNew();
    const auditId = crypto.randomUUID();
    await expect(
      env.DB.batch([
        env.DB.prepare('INSERT INTO xero_projects_audit VALUES(?,?,?,?,?,?,?)').bind(
          auditId,
          actor.id,
          actor.email,
          'synthetic_claim_started',
          old.id,
          '{}',
          NOW,
        ),
        staleClaim,
      ]),
    ).rejects.toThrow('CATALOGUE_SOURCE_LOCKED');
    expect(
      await env.DB.prepare('SELECT * FROM xero_projects_upload_outbox WHERE id=?')
        .bind(old.id)
        .first(),
    ).toEqual(before);
    expect(
      await env.DB.prepare('SELECT id FROM xero_projects_audit WHERE id=?').bind(auditId).first(),
    ).toBeNull();
  });

  it('blocks new outboxes and requeue but permits explicit cancellation and receipt-only reconciliation', async () => {
    const unsent = await projectsFixture();
    const newItem = await projectsFixture({ insert: false });
    const accepted = await projectsFixture({ state: 'provider_accepted', attempts: 1 });
    await applyNew();
    await expect(newItem.insert.run()).rejects.toThrow('CATALOGUE_SOURCE_LOCKED');
    await env.DB.prepare(
      "UPDATE xero_projects_upload_outbox SET state='cancelled',last_error_code='REVIEW_REQUIRED_NO_WRITE' WHERE id=?",
    )
      .bind(unsent.id)
      .run();
    for (const state of ['queued', 'retry_wait', 'leased'])
      await expect(
        env.DB.prepare('UPDATE xero_projects_upload_outbox SET state=? WHERE id=?')
          .bind(state, unsent.id)
          .run(),
      ).rejects.toThrow('CATALOGUE_SOURCE_LOCKED');
    const immutable = await env.DB.prepare(
      'SELECT payload_json,payload_hash,idempotency_key,remote_time_entry_id FROM xero_projects_upload_outbox WHERE id=?',
    )
      .bind(accepted.id)
      .first();
    await env.DB.prepare(
      "UPDATE xero_projects_upload_outbox SET source_drift=1,state='needs_attention' WHERE id=?",
    )
      .bind(accepted.id)
      .run();
    await env.DB.prepare(
      "UPDATE xero_projects_upload_outbox SET state='provider_accepted',last_status_checked_at=? WHERE id=?",
    )
      .bind(NOW + 1, accepted.id)
      .run();
    expect(
      await env.DB.prepare(
        'SELECT payload_json,payload_hash,idempotency_key,remote_time_entry_id FROM xero_projects_upload_outbox WHERE id=?',
      )
        .bind(accepted.id)
        .first(),
    ).toEqual(immutable);
    expect(
      await env.DB.prepare('SELECT source_drift,state FROM xero_projects_upload_outbox WHERE id=?')
        .bind(accepted.id)
        .first(),
    ).toEqual({ source_drift: 1, state: 'provider_accepted' });
  });
});

describe('durable source cutover and current selection', () => {
  it('stops FYI before a remote read and blocks direct CSV/legacy writes after promotion', async () => {
    await applyNew();
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    await expect(
      syncFromFyi(
        new D1TimeStore(env.DB),
        {
          baseUrl: 'https://api-ap-southeast-2.fyi.app/external',
          accessId: 'synthetic',
          accessSecret: 'synthetic',
        },
        'manual',
      ),
    ).rejects.toThrow('CATALOGUE_SOURCE_LOCKED');
    expect(network).not.toHaveBeenCalled();
    await expect(requireLegacyCatalogueSource(env.DB)).rejects.toMatchObject({
      code: 'CATALOGUE_SOURCE_LOCKED',
    });
    await expect(
      new D1TimeStore(env.DB).syncCatalog(
        'csv',
        [{ externalId: 'new-legacy', name: 'Legacy', active: true }],
        [],
        false,
      ),
    ).rejects.toThrow('CATALOGUE_SOURCE_LOCKED');
    await expect(env.DB.prepare("UPDATE clients SET name='Overwrite'").run()).rejects.toThrow(
      'CATALOGUE_SOURCE_LOCKED',
    );
    await expect(env.DB.prepare('DELETE FROM jobs').run()).rejects.toThrow(
      'CATALOGUE_SOURCE_LOCKED',
    );
    const local = await env.DB.prepare('SELECT id FROM jobs').first<{ id: string }>();
    await expect(
      new D1TimeStore(env.DB).setJobBillableDefault(local!.id, false),
    ).resolves.toMatchObject({ defaultBillable: false });
  });

  it('rejects a forged unbound promotion marker and fails closed when source state is missing', async () => {
    await applyNew();
    await env.DB.prepare(
      "UPDATE xpm_catalogue_control SET promotion_run_id='not-a-reviewed-run' WHERE id=1",
    ).run();
    await expect(env.DB.prepare("UPDATE clients SET name='Overwrite'").run()).rejects.toThrow(
      'CATALOGUE_SOURCE_LOCKED',
    );
    await env.DB.prepare('DELETE FROM xpm_catalogue_control').run();
    await expect(env.DB.prepare('UPDATE jobs SET active=0').run()).rejects.toThrow(
      'CATALOGUE_SOURCE_LOCKED',
    );
    await expect(requireLegacyCatalogueSource(env.DB)).rejects.toMatchObject({
      code: 'CATALOGUE_STATE',
    });
  });

  it('preserves unmatched local rows and hides them from new-work selectors without archiving', async () => {
    await localClient(LOCAL_CLIENT_B, 'Unmatched historical client');
    await localJob(LOCAL_JOB_B, LOCAL_CLIENT_B);
    const { preview } = await applyNew();
    expect(preview).toMatchObject({ unmappedLocalClients: 1, unmappedLocalJobs: 1 });
    expect(
      await env.DB.prepare('SELECT active FROM clients WHERE id=?').bind(LOCAL_CLIENT_B).first(),
    ).toEqual({ active: 1 });
    expect(
      await env.DB.prepare('SELECT active FROM jobs WHERE id=?').bind(LOCAL_JOB_B).first(),
    ).toEqual({ active: 1 });
    const selection = await getXpmCatalogueSelection(env.DB);
    expect(selection!.clients).toHaveLength(1);
    expect(selection!.jobs).toHaveLength(1);
    expect(selection!.clients[0].id).not.toBe(LOCAL_CLIENT_B);
    await expect(
      assertCurrentXpmSelection(env.DB, { clientId: LOCAL_CLIENT_B, jobId: LOCAL_JOB_B }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_SELECTION' });
    await expect(
      assertCurrentXpmSelection(env.DB, {
        clientId: selection!.clients[0].id,
        jobId: selection!.jobs[0].id,
      }),
    ).resolves.toMatchObject({ generation: 1, tenantId: TENANT });
  });

  it('reuses durable mappings on refresh and retains absent jobs without treating them as current', async () => {
    await applyNew();
    const before = await env.DB.prepare('SELECT * FROM jobs').first();
    const run = await stage(provider([client(CLIENT, 'Updated XPM client')], []), 1);
    expect(run).toMatchObject({ resolvedCount: 1, clientCount: 1, jobCount: 0 });
    const preview = await previewCatalogue(
      bindings(),
      actor,
      run.id,
      { expectedReviewRevision: 0 },
      NOW,
    );
    await promoteCatalogue(bindings(), actor, run.id, preview, NOW);
    expect(await env.DB.prepare('SELECT * FROM jobs').first()).toEqual(before);
    expect((await getXpmCatalogueSelection(env.DB))!.jobs).toEqual([]);
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_job_links').first(),
    ).toEqual({ n: 1 });
    expect((await catalogueSource(env.DB)).generation).toBe(2);
  });

  it('locks established identities and rejects a stale generation from another complete stage', async () => {
    const first = await createPlan(),
      second = await createPlan();
    await promoteCatalogue(bindings(), actor, first.run.id, first.preview, NOW);
    await expect(
      promoteCatalogue(bindings(), actor, second.run.id, second.preview, NOW),
    ).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    const refresh = await stage(provider(), 1);
    await expect(
      saveCatalogueMappings(
        bindings(),
        actor,
        refresh.id,
        {
          expectedReviewRevision: 0,
          mappings: [{ kind: 'client', xpmUuid: CLIENT, action: 'create' }],
        },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CATALOGUE_MAPPING_LOCKED' });
  });

  it('pages staged and local inventories independently of display helper caps', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B);
    const run = await stage(provider([client(), client(CLIENT_B)], []));
    const first = await catalogueItems(bindings(), actor, run.id.toUpperCase(), {
      kind: 'client',
      limit: 1,
    });
    const second = await catalogueItems(bindings(), actor, run.id, {
      kind: 'client',
      limit: 1,
      after: first.nextCursor!,
    });
    expect(first.items[0].xpmUuid).not.toBe(second.items[0].xpmUuid);
    expect(second.nextCursor).toBeNull();
    const locals = await localCatalogueItems(bindings(), actor, { kind: 'client', limit: 1 });
    const next = await localCatalogueItems(bindings(), actor, {
      kind: 'client',
      limit: 1,
      after: locals.nextCursor!,
    });
    expect(locals.items[0].id).not.toBe(next.items[0].id);
  });
});

function app(role = 'admin') {
  const root = new Hono<{ Bindings: CatalogueEnv; Variables: { actor: User } }>();
  root.use('*', async (c, next) => {
    c.set('actor', { ...actor, role } as User);
    await next();
  });
  root.route('/api/xpm-catalogue', xpmCatalogueRoutes({ fetcher: provider(), clock: () => NOW }));
  return root;
}

describe('explicit holds on the initial read-only client switch', () => {
  const origin = 'https://versatiletimekeeping.com.au';
  const live = (overrides: Partial<CatalogueEnv> = {}) =>
    bindings({
      XPM_REDIRECT_URI: origin + '/api/xpm/oauth/callback',
      XPM_CATALOGUE_ONLY: 'true',
      XPM_TIME_ENABLED: 'false',
      XPM_READ_ENABLED: 'false',
      XPM_CONSENT_RESET_ENABLED: 'false',
      XERO_ENABLED: 'false',
      ...overrides,
    });

  beforeEach(async () => {
    await seedConnection(XPM_READ_SCOPES);
    await env.DB.prepare('UPDATE xpm_time_control SET paused=1 WHERE id=1').run();
  });

  const fixtureClient = (name: string, uuid: string = crypto.randomUUID()) => ({
    ...client(uuid, name),
    clientCode: '',
  });

  function collect(
    clients: ReturnType<typeof client>[],
    jobs: ReturnType<typeof job>[] = [],
    generation = 0,
  ) {
    const first = 'https://api.xero.com/practicemanager/3.1/client.api/paged-list?pageSize=200';
    const fetcher = provider(clients, jobs, (url) => {
      if (clients.length <= 200 || !url.pathname.endsWith('client.api/paged-list')) return;
      const second = url.searchParams.has('pageToken');
      return json({
        status: 'OK',
        clients: second ? clients.slice(200) : clients.slice(0, 200),
        pagination: { links: { first, ...(!second && { next: first + '&pageToken=second' }) } },
      });
    });
    return stageCatalogue(
      live(),
      actor,
      { tenantId: TENANT, expectedConnectionRevision: 7, expectedGeneration: generation },
      fetcher,
      () => NOW,
    );
  }

  function post(
    id: string,
    action: string,
    body: unknown,
    options: { role?: string; csrf?: boolean; host?: string; env?: Partial<CatalogueEnv> } = {},
  ) {
    return app(options.role).request(
      `${options.host ?? origin}/api/xpm-catalogue/runs/${id}/${action}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'timekeeper.csrf=synthetic',
          ...(options.csrf !== false && { 'x-csrf-token': 'synthetic' }),
        },
        body: JSON.stringify(body),
      },
      live(options.env),
    );
  }

  async function approve(
    id: string,
    action: 'link-clients' | 'reconcile',
    rows: ReturnType<typeof client>[],
  ) {
    const plan = await catalogueReconciliation(live(), actor, id, NOW);
    const response = await post(id, action, {
      planHash: plan.planHash,
      expectedLocalRevision: plan.localRevision,
      expectedReviewRevision: plan.reviewRevision,
      xpmUuids: rows.map((row) => row.uuid),
      ...(action === 'reconcile' && { kind: 'client', action: 'create' }),
    });
    expect(await response.json()).toMatchObject({ savedCount: rows.length });
  }

  it('switches only approved clients, preserves old work and reopens held identities on refresh', async () => {
    const linked = Array.from({ length: 302 }, (_, i) => fixtureClient(`Agency ${i}`));
    const additions = Array.from({ length: 40 }, (_, i) => fixtureClient(`New enterprise ${i}`));
    const held = [
      'Shared name',
      'Shared name',
      'Shared name',
      'Pending review',
      'Wait for instructions',
    ].map((name) => fixtureClient(name));
    const incoming = [...linked, ...additions, ...held];
    const local = [
      ...linked.map((row) => row.name),
      ...Array.from({ length: 7 }, (_, i) => `Historical ${i}`),
    ].map((name) => ({ id: crypto.randomUUID(), name }));
    await env.DB.prepare(
      `INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
      SELECT value->>'id','csv:'||(value->>'id'),'csv',value->>'name',1,1,1,1 FROM json_each(?)`,
    )
      .bind(JSON.stringify(local))
      .run();
    await localJob(LOCAL_JOB, local[0].id);
    const store = new D1TimeStore(env.DB);
    const user = await store.upsertUser({
      accessSubject: crypto.randomUUID(),
      email: 'staff@example.test',
      displayName: 'Synthetic staff',
      role: 'employee',
    });
    await store.createEntry(user.id, {
      workType: 'client',
      clientId: local[0].id,
      jobId: LOCAL_JOB,
      billable: true,
      notes: 'Previous job',
      startAt: new Date(NOW - 60_000),
      endAt: new Date(NOW),
    });
    const history = await env.DB.prepare('SELECT * FROM time_entries').first();
    const oldJob = await env.DB.prepare('SELECT * FROM jobs').first();
    const group = {
      uuid: crypto.randomUUID(),
      name: 'Synthetic group',
      clients: [linked[0], additions[0], held[0]].map(({ uuid, name }) => ({
        uuid,
        name,
        active: true,
      })),
    };
    await env.DB.prepare(
      `UPDATE xpm_client_groups SET tenant_id=?,connection_id=?,connection_revision=7,
      revision=1,synced_at=?,synced_by=?,groups_json=? WHERE id=1`,
    )
      .bind(TENANT, CONNECTION, NOW, actor.id, JSON.stringify([group]))
      .run();

    const run = await collect(incoming);
    expect(run).toMatchObject({ clientCount: 347, jobCount: 0 });
    await approve(run.id, 'link-clients', linked.slice(0, 200));
    await approve(run.id, 'link-clients', linked.slice(200));
    const before = await catalogueReconciliation(live(), actor, run.id, NOW);
    expect(before.counts.client).toMatchObject({ existing: 302, new: 42, conflict: 3 });
    await approve(run.id, 'reconcile', additions);
    const after = await catalogueReconciliation(live(), actor, run.id, NOW);
    expect(after.counts.client).toMatchObject({ existing: 302, reviewed: 40, new: 2, conflict: 3 });
    const request = { expectedReviewRevision: after.reviewRevision };
    expect((await post(run.id, 'preview', request)).status).toBe(409);
    const deferredClientUuids = held.map((row) => row.uuid);
    for (const ids of [
      deferredClientUuids.slice(1),
      [linked[0].uuid, ...deferredClientUuids.slice(1)],
      [additions[0].uuid, ...deferredClientUuids],
    ]) {
      expect((await post(run.id, 'preview', { ...request, deferredClientUuids: ids })).status).toBe(
        409,
      );
    }
    const preview = (await (
      await post(run.id, 'preview', { ...request, deferredClientUuids })
    ).json()) as CataloguePreview;
    expect(preview).toMatchObject({
      visibleClientCount: 342,
      unmappedLocalClients: 7,
      unmappedLocalJobs: 1,
      counts: {
        clientsCreated: 40,
        clientsUpdated: 302,
        jobsCreated: 0,
        jobsUpdated: 0,
        clientsArchived: 0,
        jobsArchived: 0,
      },
    });
    expect(preview.deferredClients).toHaveLength(5);
    expect(preview.deferredClients).toEqual(
      expect.arrayContaining(held.map(({ uuid, name }) => ({ xpmUuid: uuid, name }))),
    );
    expect(preview.confirmation).toBe(
      `PROMOTE XPM ${TENANT} HOLD 5 ${preview.previewHash.slice(0, 12).toUpperCase()}`,
    );
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
    const { previewHash, confirmation } = preview;
    const applied = await post(run.id, 'promote', { previewHash, confirmation });
    expect(await applied.json()).toMatchObject({
      source: 'xpm',
      generation: 1,
      counts: preview.counts,
    });
    const audit = await env.DB.prepare(
      "SELECT details_json FROM xpm_catalogue_events WHERE run_id=? AND action='catalogue_promoted'",
    )
      .bind(run.id)
      .first<string>('details_json');
    expect(JSON.parse(audit!)).toMatchObject({
      deferredClientUuids: [...deferredClientUuids].sort(),
    });
    expect(
      await env.DB.prepare('SELECT COUNT(*) FROM xpm_catalogue_items WHERE run_id=?')
        .bind(run.id)
        .first('COUNT(*)'),
    ).toBe(347);
    expect(
      await env.DB.prepare('SELECT COUNT(*) FROM xpm_catalogue_decisions WHERE run_id=?')
        .bind(run.id)
        .first('COUNT(*)'),
    ).toBe(342);
    expect(await env.DB.prepare('SELECT * FROM time_entries').first()).toEqual(history);
    expect(await env.DB.prepare('SELECT * FROM jobs').first()).toEqual(oldJob);
    const selection = await getXpmCatalogueSelection(env.DB);
    expect(selection!.jobs).toEqual([]);
    expect(selection!.clients).toHaveLength(342);
    expect(selection!.clients.map((c) => c.name).sort()).toEqual(
      [...linked, ...additions].map((c) => c.name).sort(),
    );
    await expect(
      assertCurrentXpmSelection(env.DB, { clientId: local[302].id }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_SELECTION' });
    await expect(
      assertCurrentXpmSelection(env.DB, { clientId: local[0].id, jobId: LOCAL_JOB }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_SELECTION' });

    const clientId = selection!.clients.find((c) => c.name === additions[0].name)!.id;
    const options = await groupOptions(live());
    expect(options.groups[0].clientIds).toEqual([local[0].id, clientId].sort());
    const filtered = await getXpmCatalogueSelection(env.DB, {
      allowedClientIds: options.groups[0].clientIds,
    });
    expect(filtered!.clients.map((c) => c.id).sort()).toEqual([local[0].id, clientId].sort());
    await expect(assertCurrentXpmSelection(env.DB, { clientId })).resolves.toMatchObject({
      generation: 1,
    });
    const entry = await store.createEntry(user.id, {
      workType: 'client',
      clientId,
      billable: true,
      notes: 'Client only',
      startAt: new Date(NOW),
      endAt: new Date(NOW + 900_000),
    });
    expect(entry.jobId).toBeNull();
    const report = await readGroups(live(), { from: '2026-12-12', to: '2026-12-12' });
    expect(report.groups[0].clients.map((c) => c.time)).toMatchObject([
      { billableMs: 60_000 },
      { localId: clientId, billableMs: 900_000 },
      null,
    ]);
    expect(await env.DB.prepare('SELECT paused FROM xpm_time_control WHERE id=1').first()).toEqual({
      paused: 1,
    });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_time_deliveries').first()).toEqual({
      n: 0,
    });

    const refresh = await collect(incoming, [job(JOB, additions[0].uuid)], 1);
    expect(refresh).toMatchObject({ resolvedCount: 342, clientCount: 347, jobCount: 1 });
    const plan = await catalogueReconciliation(live(), actor, refresh.id, NOW);
    expect(
      plan.items
        .filter((i) => i.kind === 'client' && !i.decision)
        .map((i) => i.xpmUuid)
        .sort(),
    ).toEqual([...deferredClientUuids].sort());
    expect(plan.items.find((i) => i.kind === 'job')).toMatchObject({
      category: 'new',
      parentUuid: additions[0].uuid,
    });
  });

  const approved = fixtureClient('Approved client', CLIENT);
  // XPM GUIDs need not use an RFC UUID variant or version.
  const pending = fixtureClient('Needs review', 'abcd1000-3333-0000-0000-111111111101');
  const hold = { expectedReviewRevision: 1, deferredClientUuids: [pending.uuid.toUpperCase()] };
  async function partialReview() {
    const { id } = await collect([approved, pending]);
    await approve(id, 'reconcile', [approved]);
    return id;
  }

  it('requires a non-empty, bounded set of distinct undecided IDs and an approved client', async () => {
    const { id } = await collect([approved, pending]);
    expect(
      (
        await post(id, 'preview', {
          expectedReviewRevision: 0,
          deferredClientUuids: [approved.uuid, pending.uuid],
        })
      ).status,
    ).toBe(409);
    await approve(id, 'reconcile', [approved]);
    for (const ids of [
      [],
      ['invalid'],
      [pending.uuid, pending.uuid.toUpperCase()],
      Array.from({ length: 201 }, () => crypto.randomUUID()),
    ]) {
      expect((await post(id, 'preview', { ...hold, deferredClientUuids: ids })).status).toBe(400);
    }
    for (const body of [
      { ...hold, expectedReviewRevision: 0 },
      { ...hold, deferredClientUuids: [CLIENT_B] },
      { expectedReviewRevision: 1 },
    ]) {
      expect((await post(id, 'preview', body)).status).toBe(409);
    }
    expect((await post(id, 'preview', hold)).status).toBe(200);
    expect((await post(id, 'preview', { expectedReviewRevision: 1 })).status).toBe(409);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('checks role, CSRF, live origin and read-only configuration at both steps and binds the typed hold confirmation', async () => {
    const id = await partialReview();
    const { previewHash, confirmation, deferredClients } = await previewCatalogue(
      live(),
      actor,
      id,
      hold,
      NOW,
      origin,
    );
    expect(deferredClients).toEqual([{ xpmUuid: pending.uuid, name: pending.name }]);
    const commit = { previewHash, confirmation };
    for (const options of [
      { role: 'employee' },
      { csrf: false },
      { host: 'https://runtime.example.test' },
      { env: { XPM_CATALOGUE_ONLY: 'false' } },
      { env: { XERO_ENABLED: 'true' } },
      { env: { XPM_CONSENT_RESET_ENABLED: 'true' } },
    ]) {
      expect((await post(id, 'preview', hold, options)).status).toBe(403);
      expect((await post(id, 'promote', commit, options)).status).toBe(403);
    }
    expect(
      (await post(id, 'promote', { ...commit, confirmation: confirmation.replace(' HOLD 1', '') }))
        .status,
    ).toBe(409);
    expect(
      (await post(id, 'promote', { ...commit, deferredClientUuids: [pending.uuid] })).status,
    ).toBe(400);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('rejects jobs even when their client and job decisions are complete', async () => {
    const { id } = await collect([approved, pending], [job()]);
    await saveCatalogueMappings(
      live(),
      actor,
      id,
      {
        expectedReviewRevision: 0,
        mappings: [
          { kind: 'client', action: 'create', xpmUuid: approved.uuid },
          { kind: 'job', action: 'create', xpmUuid: JOB },
        ],
      },
      NOW,
    );
    expect((await post(id, 'preview', hold)).status).toBe(409);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('prevents a smaller snapshot from hiding previously established reporting links', async () => {
    await localClient(LOCAL_CLIENT, 'Former client');
    const former = fixtureClient('Former client', CLIENT_B);
    const first = await collect([former]);
    await approve(first.id, 'link-clients', [former]);
    const id = await partialReview();
    expect((await post(id, 'preview', hold)).status).toBe(409);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('rechecks the paused delivery control and the actual read-only grant before applying', async () => {
    const id = await partialReview();
    expect((await catalogueStatus(live(), actor, origin)).canDeferClients).toBe(true);
    const { previewHash, confirmation } = await previewCatalogue(
      live(),
      actor,
      id,
      hold,
      NOW,
      origin,
    );
    await env.DB.prepare('UPDATE xpm_time_control SET paused=0 WHERE id=1').run();
    expect((await catalogueStatus(live(), actor, origin)).canDeferClients).toBeFalsy();
    expect((await post(id, 'preview', hold)).status).toBe(409);
    expect((await post(id, 'promote', { previewHash, confirmation })).status).toBe(409);
    await env.DB.prepare('UPDATE xpm_time_control SET paused=1 WHERE id=1').run();
    await seedConnection(XPM_SCOPES);
    expect((await catalogueStatus(live(), actor, origin)).canDeferClients).toBeFalsy();
    expect((await post(id, 'preview', hold)).status).toBe(409);
    expect((await post(id, 'promote', { previewHash, confirmation })).status).toBe(409);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('fences a delivery change between final validation and the write batch', async () => {
    const id = await partialReview();
    const preview = await previewCatalogue(live(), actor, id, hold, NOW, origin);
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            await target.prepare('UPDATE xpm_time_control SET paused=0 WHERE id=1').run();
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(
      promoteCatalogue(live({ DB: db }), actor, id, preview, NOW, origin),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
    expect(
      await env.DB.prepare('SELECT paused FROM xpm_time_control WHERE id=1').first('paused'),
    ).toBe(0);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('rolls back the switch, clients, links and audit event if a linked client is not selectable at commit', async () => {
    const id = await partialReview();
    const preview = await previewCatalogue(live(), actor, id, hold, NOW, origin);
    await env.DB.exec(
      'CREATE TRIGGER held_fixture AFTER INSERT ON xpm_catalogue_client_links BEGIN UPDATE clients SET active=0 WHERE id=NEW.client_id; END;',
    );
    try {
      await expect(promoteCatalogue(live(), actor, id, preview, NOW, origin)).rejects.toMatchObject(
        { code: 'CATALOGUE_CONFLICT' },
      );
      expect(await catalogueSource(env.DB)).toMatchObject({
        source: 'legacy',
        generation: 0,
        promotion_run_id: null,
      });
      expect(
        await env.DB.prepare(
          `SELECT (SELECT COUNT(*) FROM clients) AS clients,
        (SELECT COUNT(*) FROM xpm_catalogue_client_links) AS links,
        (SELECT COUNT(*) FROM xpm_catalogue_events WHERE action='catalogue_promoted') AS events,
        (SELECT state FROM xpm_catalogue_runs WHERE id=?) AS state`,
        )
          .bind(id)
          .first(),
      ).toEqual({ clients: 0, links: 0, events: 0, state: 'reviewed' });
    } finally {
      await env.DB.exec('DROP TRIGGER held_fixture;');
    }
  });

  it('rejects stale and superseded previews without creating clients', async () => {
    const id = await partialReview();
    const preview = await previewCatalogue(live(), actor, id, hold, NOW, origin);
    await expect(
      promoteCatalogue(live(), actor, id, preview, preview.expiresAt, origin),
    ).rejects.toMatchObject({ code: 'CATALOGUE_EXPIRED' });
    await collect([approved, pending]);
    expect((await post(id, 'preview', hold)).status).toBe(409);
    await expect(promoteCatalogue(live(), actor, id, preview, NOW, origin)).rejects.toMatchObject({
      code: 'CATALOGUE_CONFLICT',
    });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('requires a fresh review if the local inventory changes before confirmation', async () => {
    const id = await partialReview();
    const { previewHash, confirmation } = await previewCatalogue(
      live(),
      actor,
      id,
      hold,
      NOW,
      origin,
    );
    await localClient();
    expect((await post(id, 'promote', { previewHash, confirmation })).status).toBe(409);
    expect(
      await env.DB.prepare('SELECT id FROM clients')
        .all()
        .then((r) => r.results),
    ).toEqual([{ id: LOCAL_CLIENT }]);
    expect(await getXpmCatalogueSelection(env.DB)).toBeNull();
  });

  it('never carries the held set into a subsequent source refresh', async () => {
    const id = await partialReview();
    const preview = await previewCatalogue(live(), actor, id, hold, NOW, origin);
    await promoteCatalogue(live(), actor, id, preview, NOW, origin);
    expect((await catalogueStatus(live(), actor, origin)).canDeferClients).toBeFalsy();
    const next = await collect([approved, pending], [], 1);
    expect(next.resolvedCount).toBe(1);
    expect((await post(next.id, 'preview', { ...hold, expectedReviewRevision: 0 })).status).toBe(
      409,
    );
    expect((await post(next.id, 'preview', { expectedReviewRevision: 0 })).status).toBe(409);
    const decision = await saveCatalogueMappings(
      live(),
      actor,
      next.id,
      {
        expectedReviewRevision: 0,
        mappings: [{ kind: 'client', action: 'create', xpmUuid: pending.uuid }],
      },
      NOW,
    );
    const complete = await previewCatalogue(
      live(),
      actor,
      next.id,
      { expectedReviewRevision: decision.reviewRevision },
      NOW,
      origin,
    );
    expect(complete.deferredClients).toBeUndefined();
    expect(complete.confirmation).not.toContain('HOLD');
    await promoteCatalogue(live(), actor, next.id, complete, NOW, origin);
    expect((await getXpmCatalogueSelection(env.DB))!.clients).toHaveLength(2);
  });
});

describe('unmounted catalogue admin router', () => {
  it('requires administrator identity, CSRF and strict action schemas', async () => {
    expect(
      (
        await app('employee').request(
          'https://runtime.example.test/api/xpm-catalogue/status',
          {},
          bindings(),
        )
      ).status,
    ).toBe(403);
    const target = 'https://runtime.example.test/api/xpm-catalogue/stage';
    const body = { tenantId: TENANT, expectedConnectionRevision: 7, expectedGeneration: 0 };
    expect(
      (await app().request(target, { method: 'POST', body: JSON.stringify(body) }, bindings()))
        .status,
    ).toBe(403);
    const headers = {
      'Content-Type': 'application/json',
      Cookie: 'timekeeper.csrf=synthetic',
      'x-csrf-token': 'synthetic',
    };
    expect(
      (
        await app().request(
          target,
          { method: 'POST', headers, body: JSON.stringify({ ...body, rawSnapshot: [] }) },
          bindings(),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app().request(
          target,
          { method: 'POST', headers, body: JSON.stringify(body) },
          bindings({ XPM_CATALOGUE_ENABLED: undefined }),
        )
      ).status,
    ).toBe(503);
    expect(
      (
        await app().request(
          target,
          { method: 'POST', headers, body: JSON.stringify(body) },
          bindings(),
        )
      ).status,
    ).toBe(201);
  });
});
