import { accessToken, connection, parsePracticeChoices } from '../xpm/oauth';
import { requireAdmin, requireEnabled, requireUuid, type XpmActor, XpmProblem } from '../xpm/types';
import { boundedJson, CONNECTIONS_URL, requireSuccess, retrySeconds, send } from '../xpm-read/http';
import { sha256 } from '../xero/crypto';
import { fetchXpmCatalogue } from './catalogue';
import { catalogueSource } from './source';
import { BULK_CREATE_REVIEW, bulkCreateFingerprint } from './reconciliation-review';
import { deferredPlan, readOnlyGrant, type DeferredPlan } from './deferred';
import type {
  CatalogueEnv,
  CatalogueKind,
  CataloguePreview,
  CatalogueRun,
  MappingInput,
  PromotionCounts,
} from './runtime-types';

const SNAPSHOT_AGE = 24 * 60 * 60_000;
const PREVIEW_AGE = 10 * 60_000;
const COLLECTION_LEASE = 15 * 60_000;
const NO_LEGACY_RUN = `NOT EXISTS(SELECT 1 FROM sync_runs WHERE status='running')`;
const NO_UNRESOLVED_PROJECTS = `NOT EXISTS(SELECT 1 FROM xpm_catalogue_unresolved_projects)`;
const CLIENT_FP = (alias: string) =>
  `json_array(${alias}.id,${alias}.external_id,${alias}.source,${alias}.name,${alias}.client_code,${alias}.export_code,${alias}.active)`;
const JOB_FP = (alias: string) =>
  `json_array(${alias}.id,${alias}.external_id,${alias}.source,${alias}.client_id,${alias}.name,${alias}.job_code,${alias}.status,${alias}.active)`;

function problem(code: string, message: string, status = 409): never {
  throw new XpmProblem(code, message, status);
}
function enabled(env: CatalogueEnv, actor: XpmActor): void {
  requireAdmin(actor);
  requireEnabled(env);
  if (env.XPM_CATALOGUE_ENABLED !== 'true')
    problem('CATALOGUE_DISABLED', 'The XPM catalogue workflow is disabled.', 503);
}
function integer(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0)
    problem('CATALOGUE_INPUT', 'Use the current server-provided catalogue revision.', 400);
  return value;
}
function kind(value: CatalogueKind): CatalogueKind {
  if (value !== 'client' && value !== 'job')
    problem('CATALOGUE_INPUT', 'Invalid catalogue kind.', 400);
  return value;
}

/** An upsert assertion fails even when its singleton guard row was deleted. */
function guard(db: D1Database, condition: string, values: (string | number | null)[]) {
  return db
    .prepare(
      `INSERT INTO xpm_catalogue_guard(id,asserted)
    VALUES(1,CASE WHEN ${condition} THEN 1 ELSE 0 END)
    ON CONFLICT(id) DO UPDATE SET asserted=excluded.asserted`,
    )
    .bind(...values);
}
function fence(run: CatalogueRun) {
  return {
    sql: `EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND connected=1 AND reconnect_required=0
      AND tenant_id=? AND connection_id=? AND connection_revision=?)
      AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND generation=?
        AND (source='legacy' OR tenant_id=?))`,
    values: [
      run.tenant_id,
      run.connection_id,
      run.connection_revision,
      run.base_generation,
      run.tenant_id,
    ],
  };
}
async function atomic(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await db.batch(statements);
  } catch {
    problem(
      'CATALOGUE_CONFLICT',
      'The catalogue, connection or review changed. Refresh the preview; no partial promotion was applied.',
    );
  }
}
function event(
  db: D1Database,
  actor: XpmActor,
  run: CatalogueRun,
  action: string,
  details: unknown,
  now: number,
) {
  return db
    .prepare(`INSERT INTO xpm_catalogue_events VALUES(?,?,?,?,?,?,?)`)
    .bind(
      crypto.randomUUID(),
      run.id,
      actor.id,
      action,
      run.tenant_id,
      JSON.stringify(details),
      now,
    );
}
async function loadRun(db: D1Database, id: string): Promise<CatalogueRun> {
  const run = await db
    .prepare('SELECT * FROM xpm_catalogue_runs WHERE id=?')
    .bind(requireUuid(id))
    .first<CatalogueRun>();
  if (!run) problem('CATALOGUE_NOT_FOUND', 'Catalogue run not found.', 404);
  return run;
}
/** Server-only prerequisite shared by manual mapping and bulk reconciliation. */
export async function editableCatalogueRun(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  now: number,
) {
  enabled(env, actor);
  const run = await loadRun(env.DB, id);
  if (!['staged', 'reviewed'].includes(run.state))
    problem('CATALOGUE_STATE', 'Use a completed, unapplied catalogue stage.');
  if (run.completed_at === null || run.completed_at + SNAPSHOT_AGE <= now)
    problem('CATALOGUE_EXPIRED', 'Stage the catalogue again; this snapshot is over 24 hours old.');
  const condition = fence(run);
  if (
    !(await env.DB.prepare(`SELECT 1 AS ok WHERE ${condition.sql}`)
      .bind(...condition.values)
      .first())
  )
    problem(
      'CONNECTION_CHANGED',
      'The selected practice or catalogue generation changed. Stage again.',
    );
  return run;
}

function storedPreview(run: CatalogueRun): CataloguePreview | null {
  if (!run.preview_json) return null;
  try {
    return JSON.parse(run.preview_json) as CataloguePreview;
  } catch {
    return null;
  }
}

async function summary(db: D1Database, run: CatalogueRun) {
  const count = await db
    .prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_decisions WHERE run_id=?')
    .bind(run.id)
    .first<{ n: number }>();
  return {
    id: run.id,
    tenantId: run.tenant_id,
    connectionRevision: run.connection_revision,
    baseGeneration: run.base_generation,
    state: run.state,
    reviewRevision: run.review_revision,
    clientCount: run.client_count,
    jobCount: run.job_count,
    resolvedCount: count?.n ?? 0,
    startedAt: run.started_at,
    completedAt: run.completed_at,
    preview: storedPreview(run),
  };
}

const LIVE_ORIGIN = 'https://versatiletimekeeping.com.au';

export function reportLinksEnabled(env: CatalogueEnv, url?: string) {
  return (
    !!url &&
    new URL(url).origin === LIVE_ORIGIN &&
    env.XPM_REDIRECT_URI === LIVE_ORIGIN + '/api/xpm/oauth/callback' &&
    env.XPM_ENABLED === 'true' &&
    env.XPM_CATALOGUE_ENABLED === 'true' &&
    env.XPM_TIME_ENABLED === 'false' &&
    env.XERO_ENABLED === 'false' &&
    env.XPM_READ_ENABLED !== 'true' &&
    env.XPM_PILOT_TEAM === undefined
  );
}

function deferralsEnabled(env: CatalogueEnv, url?: string) {
  return (
    reportLinksEnabled(env, url) &&
    env.XPM_CATALOGUE_ONLY === 'true' &&
    env.XPM_CONSENT_RESET_ENABLED !== 'true'
  );
}

function requireDeferrals(env: CatalogueEnv, url?: string) {
  if (!deferralsEnabled(env, url))
    problem(
      'CATALOGUE_DEFERRAL_DISABLED',
      'Holding clients requires the live read-only connection.',
      403,
    );
}

export async function catalogueStatus(env: CatalogueEnv, actor: XpmActor, url?: string) {
  requireAdmin(actor);
  const state = await catalogueSource(env.DB);
  const [current, recent, legacy] = await Promise.all([
    connection(env),
    env.DB.prepare(
      'SELECT * FROM xpm_catalogue_runs ORDER BY started_at DESC,id DESC LIMIT 10',
    ).all<CatalogueRun>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM sync_runs WHERE status='running'").first<{
      n: number;
    }>(),
  ]);
  const canLinkClients =
    reportLinksEnabled(env, url) &&
    state.source === 'legacy' &&
    current?.connected === 1 &&
    current.reconnect_required === 0 &&
    legacy?.n === 0;
  const canDeferClients =
    canLinkClients &&
    deferralsEnabled(env, url) &&
    state.generation === 0 &&
    state.active_run_id === null &&
    state.tenant_id === null &&
    state.promotion_run_id === null &&
    state.collection_run_id === null &&
    readOnlyGrant(current.scopes_json) &&
    !!(await env.DB.prepare('SELECT 1 FROM xpm_time_control WHERE id=1 AND paused=1').first());
  return {
    enabled: env.XPM_ENABLED === 'true' && env.XPM_CATALOGUE_ENABLED === 'true',
    canLinkClients,
    ...(canDeferClients ? { canDeferClients: true } : {}),
    source: state.source,
    tenantId: state.tenant_id,
    generation: state.generation,
    localRevision: state.local_revision,
    connectionRevision: current?.connection_revision ?? null,
    runningLegacySyncs: legacy?.n ?? 0,
    recentRuns: await Promise.all(recent.results.map((run) => summary(env.DB, run))),
  };
}
export async function catalogueRun(env: CatalogueEnv, actor: XpmActor, id: string) {
  enabled(env, actor);
  return summary(env.DB, await loadRun(env.DB, id));
}

export async function stageCatalogue(
  env: CatalogueEnv,
  actor: XpmActor,
  input: { tenantId: string; expectedConnectionRevision: number; expectedGeneration: number },
  fetcher: typeof fetch = fetch,
  clock: () => number = Date.now,
) {
  enabled(env, actor);
  const tenantId = requireUuid(input.tenantId);
  integer(input.expectedConnectionRevision);
  integer(input.expectedGeneration);
  const current = await connection(env);
  if (
    current?.tenant_id !== tenantId ||
    current.connection_revision !== input.expectedConnectionRevision
  )
    problem('CONNECTION_CHANGED', 'Confirm the current runtime practice and connection revision.');
  const auth = await accessToken(env, fetcher, clock);
  if (auth.tenantId !== tenantId || auth.connectionRevision !== input.expectedConnectionRevision)
    problem('CONNECTION_CHANGED', 'The runtime connection changed before collection.');
  const id = crypto.randomUUID(),
    started = clock();
  const row = {
    id,
    tenant_id: tenantId,
    connection_id: auth.connectionId,
    connection_revision: auth.connectionRevision,
    base_generation: input.expectedGeneration,
  } as CatalogueRun;
  const selected = fence(row);
  await atomic(env.DB, [
    guard(
      env.DB,
      `${selected.sql} AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND collection_lease_until<=?)`,
      [...selected.values, started],
    ),
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_runs(id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at)
      VALUES(?,?,?,?,?,'running',?,?)`,
    ).bind(
      id,
      tenantId,
      auth.connectionId,
      auth.connectionRevision,
      input.expectedGeneration,
      actor.id,
      started,
    ),
    env.DB.prepare(
      'UPDATE xpm_catalogue_control SET collection_run_id=?,collection_lease_until=? WHERE id=1',
    ).bind(id, started + COLLECTION_LEASE),
  ]);
  const beforeRequest = async () => {
    const now = clock();
    const still = await env.DB.prepare(
      `SELECT x.throttle_until FROM xpm_connection x,xpm_catalogue_control c
      WHERE x.id=1 AND c.id=1 AND x.connected=1 AND x.reconnect_required=0 AND x.tenant_id=?
      AND x.connection_id=? AND x.connection_revision=? AND c.generation=?
      AND c.collection_run_id=? AND c.collection_lease_until>?`,
    )
      .bind(tenantId, auth.connectionId, auth.connectionRevision, input.expectedGeneration, id, now)
      .first<{ throttle_until: number }>();
    if (!still) problem('CONNECTION_CHANGED', 'The collection lease or selected practice changed.');
    if (still.throttle_until > now)
      throw new XpmProblem(
        'RATE_LIMIT',
        'Xero reads are paused until the retry time.',
        429,
        Math.ceil((still.throttle_until - now) / 1000),
      );
  };
  const afterResponse = async (response: Response) => {
    const now = clock();
    if (response.status === 429)
      await env.DB.prepare(
        'UPDATE xpm_connection SET throttle_until=MAX(throttle_until,?) WHERE id=1 AND connection_revision=?',
      )
        .bind(now + retrySeconds(response, now) * 1000, auth.connectionRevision)
        .run();
    if (response.status === 401)
      await env.DB.prepare(
        'UPDATE xpm_connection SET expires_at=0 WHERE id=1 AND connection_revision=? AND token_revision=?',
      )
        .bind(auth.connectionRevision, auth.tokenRevision)
        .run();
  };
  try {
    await beforeRequest();
    const available = await send(fetcher, CONNECTIONS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' },
    });
    let choices: ReturnType<typeof parsePracticeChoices>;
    try {
      await afterResponse(available);
      requireSuccess(available, clock());
      choices = parsePracticeChoices(await boundedJson(available));
    } catch (error) {
      await available.body?.cancel().catch(() => undefined);
      throw error;
    }
    if (
      !choices.some(
        (choice) => choice.tenantId === tenantId && choice.connectionId === auth.connectionId,
      )
    ) {
      await env.DB.prepare(
        'UPDATE xpm_connection SET reconnect_required=1 WHERE id=1 AND connection_revision=?',
      )
        .bind(auth.connectionRevision)
        .run();
      problem(
        'PRACTICE_REVOKED',
        'The selected Practice Manager connection is no longer available.',
      );
    }
    const snapshot = await fetchXpmCatalogue(
      { ...auth, scopeProfile: 'runtime' },
      { fetcher, clock, beforeRequest, afterResponse },
    );
    if (
      snapshot.clients.some((client) => client.name.length > 240) ||
      snapshot.currentJobs.some((job) => job.name.length > 240)
    )
      problem(
        'CATALOGUE_LOCAL_SHAPE',
        'A source name exceeds the local 240-character limit. No label was truncated.',
        422,
      );
    const items = [
      ...snapshot.clients.map((data) => ({
        kind: 'client',
        uuid: data.clientUuid,
        parent: null,
        data,
      })),
      ...snapshot.currentJobs.map((data) => ({
        kind: 'job',
        uuid: data.jobUuid,
        parent: data.clientUuid,
        data,
      })),
    ];
    const finished = clock(),
      digest = await sha256(JSON.stringify(snapshot));
    const statements = [
      guard(
        env.DB,
        `${selected.sql} AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND collection_run_id=? AND collection_lease_until>?)`,
        [...selected.values, id, finished],
      ),
    ];
    // One bound JSON value per <=500 records, below D1's parameter and value-size limits.
    for (let offset = 0; offset < items.length; offset += 500)
      statements.push(
        env.DB.prepare(
          `INSERT INTO xpm_catalogue_items(run_id,kind,xpm_uuid,parent_uuid,data_json)
        SELECT ?,json_extract(value,'$.kind'),json_extract(value,'$.uuid'),json_extract(value,'$.parent'),json_extract(value,'$.data') FROM json_each(?)`,
        ).bind(id, JSON.stringify(items.slice(offset, offset + 500))),
      );
    statements.push(
      env.DB.prepare(
        `INSERT INTO xpm_catalogue_decisions
        SELECT i.run_id,i.kind,i.xpm_uuid,'existing',l.client_id,${CLIENT_FP('c')},?,? FROM xpm_catalogue_items i
        JOIN xpm_catalogue_client_links l ON l.tenant_id=? AND l.client_uuid=i.xpm_uuid
        JOIN clients c ON c.id=l.client_id WHERE i.run_id=? AND i.kind='client'`,
      ).bind(actor.id, finished, tenantId, id),
      env.DB.prepare(
        `INSERT INTO xpm_catalogue_decisions
        SELECT i.run_id,i.kind,i.xpm_uuid,'existing',l.job_id,${JOB_FP('j')},?,? FROM xpm_catalogue_items i
        JOIN xpm_catalogue_job_links l ON l.tenant_id=? AND l.job_uuid=i.xpm_uuid
        JOIN jobs j ON j.id=l.job_id WHERE i.run_id=? AND i.kind='job'`,
      ).bind(actor.id, finished, tenantId, id),
      env.DB.prepare(
        `UPDATE xpm_catalogue_runs SET state='staged',completed_at=?,snapshot_sha256=?,client_count=?,job_count=?,request_count=?,response_bytes=? WHERE id=? AND state='running'`,
      ).bind(
        finished,
        digest,
        snapshot.clients.length,
        snapshot.currentJobs.length,
        snapshot.requests + 1,
        snapshot.responseBytes,
        id,
      ),
      env.DB.prepare(
        'UPDATE xpm_catalogue_control SET collection_run_id=NULL,collection_lease_until=0 WHERE id=1 AND collection_run_id=?',
      ).bind(id),
      event(
        env.DB,
        actor,
        row,
        'catalogue_staged',
        {
          clients: snapshot.clients.length,
          jobs: snapshot.currentJobs.length,
          snapshotSha256: digest,
        },
        finished,
      ),
    );
    await atomic(env.DB, statements);
    return summary(env.DB, await loadRun(env.DB, id));
  } catch (error) {
    await env.DB.prepare(
      "UPDATE xpm_catalogue_runs SET state='failed',error_code=?,completed_at=? WHERE id=? AND state='running'",
    )
      .bind(error instanceof XpmProblem ? error.code : 'INTERNAL', clock(), id)
      .run()
      .catch(() => undefined);
    throw error;
  } finally {
    await env.DB.prepare(
      'UPDATE xpm_catalogue_control SET collection_run_id=NULL,collection_lease_until=0 WHERE id=1 AND collection_run_id=?',
    )
      .bind(id)
      .run()
      .catch(() => undefined);
  }
}

export async function catalogueItems(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  input: { kind: CatalogueKind; after?: string; limit?: number },
) {
  enabled(env, actor);
  id = (await loadRun(env.DB, id)).id;
  kind(input.kind);
  const limit = Math.min(100, Math.max(1, integer(input.limit ?? 100)));
  const rows = await env.DB.prepare(
    `SELECT i.kind,i.xpm_uuid,i.parent_uuid,i.data_json,d.action,d.local_id
    FROM xpm_catalogue_items i LEFT JOIN xpm_catalogue_decisions d USING(run_id,kind,xpm_uuid)
    WHERE i.run_id=? AND i.kind=? AND i.xpm_uuid>? ORDER BY i.xpm_uuid LIMIT ?`,
  )
    .bind(id, input.kind, input.after ? requireUuid(input.after) : '', limit + 1)
    .all<{
      kind: CatalogueKind;
      xpm_uuid: string;
      parent_uuid: string | null;
      data_json: string;
      action: string | null;
      local_id: string | null;
    }>();
  const visible = rows.results.slice(0, limit);
  return {
    items: visible.map((item) => ({
      kind: item.kind,
      xpmUuid: item.xpm_uuid,
      parentUuid: item.parent_uuid,
      data: JSON.parse(item.data_json),
      decision: item.action ? { action: item.action, localId: item.local_id } : null,
    })),
    nextCursor: rows.results.length > limit ? visible.at(-1)!.xpm_uuid : null,
  };
}

export async function localCatalogueItems(
  env: CatalogueEnv,
  actor: XpmActor,
  input: {
    kind: CatalogueKind;
    search?: string;
    after?: string;
    limit?: number;
    clientId?: string;
  },
) {
  enabled(env, actor);
  kind(input.kind);
  const limit = Math.min(100, Math.max(1, integer(input.limit ?? 100)));
  const search = input.search ?? '';
  if (typeof search !== 'string' || search.length > 240)
    problem('CATALOGUE_INPUT', 'Search is too long.', 400);
  if (input.clientId !== undefined && input.kind !== 'job')
    problem('CATALOGUE_INPUT', 'Only job searches can be limited to a reviewed client.', 400);
  const clientId = input.clientId === undefined ? null : requireUuid(input.clientId);
  const table = input.kind === 'client' ? 'clients' : 'jobs';
  const extra =
    input.kind === 'client' ? 'client_code AS code' : 'job_code AS code,client_id AS clientId';
  const rows = await env.DB.prepare(
    `SELECT id,name,external_id AS externalId,source,active,${extra} FROM ${table}
    WHERE id>? AND instr(lower(name),lower(?))>0 ${clientId ? 'AND client_id=?' : ''} ORDER BY id LIMIT ?`,
  )
    .bind(
      input.after ? requireUuid(input.after) : '',
      search,
      ...(clientId ? [clientId] : []),
      limit + 1,
    )
    .all<{ id: string }>();
  const visible = rows.results.slice(0, limit);
  return { items: visible, nextCursor: rows.results.length > limit ? visible.at(-1)!.id : null };
}

export async function saveCatalogueMappings(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  input: { expectedReviewRevision: number; mappings: MappingInput[] },
  now = Date.now(),
  bulkReview?: { localRevision: number; createParents: ReadonlyMap<string, string | null> },
) {
  const run = await editableCatalogueRun(env, actor, id, now);
  id = run.id;
  integer(input.expectedReviewRevision);
  if (bulkReview) integer(bulkReview.localRevision);
  if (input.expectedReviewRevision !== run.review_revision)
    problem('CATALOGUE_REVIEW_CHANGED', 'Refresh the current mapping review.');
  if (!Array.isArray(input.mappings) || !input.mappings.length || input.mappings.length > 200)
    problem('CATALOGUE_INPUT', 'Save between 1 and 200 explicit mappings.', 400);
  const seen = new Set<string>();
  const requested = input.mappings.map((mapping) => {
    const itemKind = kind(mapping.kind),
      xpmUuid = requireUuid(mapping.xpmUuid);
    if (
      !['link', 'create'].includes(mapping.action) ||
      (mapping.action === 'create' && mapping.localId !== undefined)
    )
      problem('CATALOGUE_INPUT', 'Choose an existing local record or explicitly create one.', 400);
    const key = `${itemKind}:${xpmUuid}`;
    if (seen.has(key)) problem('CATALOGUE_INPUT', 'A mapping was supplied twice.', 400);
    seen.add(key);
    return {
      kind: itemKind,
      xpmUuid,
      action: mapping.action,
      localId: mapping.action === 'link' ? requireUuid(mapping.localId) : null,
    };
  });
  const decisions: {
    kind: CatalogueKind;
    xpmUuid: string;
    action: string;
    localId: string;
    fingerprint: string | null;
  }[] = [];
  for (const itemKind of ['client', 'job'] as const) {
    const table = itemKind === 'client' ? 'clients' : 'jobs',
      links = itemKind === 'client' ? 'xpm_catalogue_client_links' : 'xpm_catalogue_job_links';
    const localColumn = itemKind === 'client' ? 'client_id' : 'job_id',
      uuidColumn = itemKind === 'client' ? 'client_uuid' : 'job_uuid';
    const rows = await env.DB.prepare(
      `SELECT json_extract(q.value,'$.xpmUuid') AS uuid,json_extract(q.value,'$.action') AS requested_action,
      json_extract(q.value,'$.localId') AS requested_local,i.xpm_uuid AS item_uuid,l.id AS local_found,
      ${itemKind === 'client' ? CLIENT_FP('l') : JOB_FP('l')} AS fingerprint,
      remote.${localColumn} AS established_local,other.tenant_id AS other_tenant,other.${uuidColumn} AS other_uuid,
      d.action AS previous_action,d.local_id AS previous_local
      FROM json_each(?) q LEFT JOIN xpm_catalogue_items i ON i.run_id=? AND i.kind=? AND i.xpm_uuid=json_extract(q.value,'$.xpmUuid')
      LEFT JOIN ${table} l ON l.id=json_extract(q.value,'$.localId')
      LEFT JOIN ${links} remote ON remote.tenant_id=? AND remote.${uuidColumn}=i.xpm_uuid
      LEFT JOIN ${links} other ON other.${localColumn}=l.id
      LEFT JOIN xpm_catalogue_decisions d ON d.run_id=i.run_id AND d.kind=i.kind AND d.xpm_uuid=i.xpm_uuid`,
    )
      .bind(
        JSON.stringify(requested.filter((item) => item.kind === itemKind)),
        id,
        itemKind,
        run.tenant_id,
      )
      .all<{
        uuid: string;
        requested_action: 'link' | 'create';
        requested_local: string | null;
        item_uuid: string | null;
        local_found: string | null;
        fingerprint: string;
        established_local: string | null;
        other_tenant: string | null;
        other_uuid: string | null;
        previous_action: string | null;
        previous_local: string | null;
      }>();
    for (const item of rows.results) {
      if (!item.item_uuid)
        problem('CATALOGUE_INPUT', 'The requested entity is not in this staged catalogue.', 400);
      if (
        item.established_local &&
        (item.requested_action !== 'link' || item.requested_local !== item.established_local)
      )
        problem(
          'CATALOGUE_MAPPING_LOCKED',
          'An established XPM identity cannot be remapped by this workflow.',
        );
      if (
        item.requested_action === 'link' &&
        (!item.local_found ||
          (item.other_uuid &&
            (item.other_uuid !== item.uuid || item.other_tenant !== run.tenant_id)))
      )
        problem(
          'CATALOGUE_MAPPING_CONFLICT',
          'The local record is missing or already belongs to a different XPM identity.',
        );
      decisions.push({
        kind: itemKind,
        xpmUuid: item.uuid,
        action: item.established_local ? 'existing' : item.requested_action,
        localId:
          item.requested_action === 'link'
            ? item.requested_local!
            : item.previous_action === 'create'
              ? item.previous_local!
              : crypto.randomUUID(),
        fingerprint:
          item.requested_action === 'link'
            ? item.fingerprint
            : bulkReview
              ? bulkCreateFingerprint(
                  bulkReview.localRevision,
                  bulkReview.createParents.get(`${itemKind}:${item.uuid}`) ?? null,
                )
              : null,
      });
    }
  }
  const selected = fence(run);
  await atomic(env.DB, [
    guard(
      env.DB,
      `${selected.sql} AND EXISTS(SELECT 1 FROM xpm_catalogue_runs WHERE id=? AND review_revision=? AND state IN ('staged','reviewed'))
      ${bulkReview ? 'AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND local_revision=?)' : ''}`,
      [
        ...selected.values,
        id,
        run.review_revision,
        ...(bulkReview ? [bulkReview.localRevision] : []),
      ],
    ),
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_decisions(run_id,kind,xpm_uuid,action,local_id,local_fingerprint,decided_by,decided_at)
      SELECT ?,json_extract(value,'$.kind'),json_extract(value,'$.xpmUuid'),json_extract(value,'$.action'),json_extract(value,'$.localId'),json_extract(value,'$.fingerprint'),?,? FROM json_each(?) WHERE 1
      ON CONFLICT(run_id,kind,xpm_uuid) DO UPDATE SET action=excluded.action,local_id=excluded.local_id,local_fingerprint=excluded.local_fingerprint,decided_by=excluded.decided_by,decided_at=excluded.decided_at`,
    ).bind(id, actor.id, now, JSON.stringify(decisions)),
    env.DB.prepare(
      `UPDATE xpm_catalogue_runs SET review_revision=review_revision+1,state='staged',preview_hash=NULL,preview_json=NULL,preview_local_revision=NULL,reviewed_by=NULL,reviewed_at=NULL WHERE id=?`,
    ).bind(id),
    event(
      env.DB,
      actor,
      run,
      bulkReview ? 'reconciliation_saved' : 'mappings_saved',
      {
        count: decisions.length,
        ...(bulkReview ? { localRevision: bulkReview.localRevision } : {}),
      },
      now,
    ),
  ]);
  return summary(env.DB, await loadRun(env.DB, id));
}

/** Internal write side for linkClientsForReports. Never accept local IDs or fingerprints from the browser. */
export async function commitReportLinks(
  env: CatalogueEnv,
  actor: XpmActor,
  url: string,
  run: CatalogueRun,
  localRevision: number,
  planHash: string,
  links: { uuid: string; localId: string; fingerprint: string }[],
  now: number,
) {
  enabled(env, actor);
  if (!reportLinksEnabled(env, url) || !links.length || links.length > 200)
    problem('CATALOGUE_LINKS_DISABLED', 'Direct client linking is unavailable here.', 403);
  const db = env.DB;
  const selected = fence(run);
  const batch = JSON.stringify(links);
  // CROSS JOIN keeps the bounded JSON list outermost for indexed lookups.
  // A newer completed snapshot supersedes an earlier review for this operation.
  // Compare the grant, inventory, stage, review and all fingerprints at the write.
  await atomic(db, [
    guard(
      db,
      `${selected.sql} AND ${NO_LEGACY_RUN}
      AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy'
        AND local_revision=? AND promotion_run_id IS NULL AND collection_lease_until<=?)
      AND EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND paused=1)
      AND EXISTS(SELECT 1 FROM xpm_catalogue_runs r WHERE r.id=? AND r.review_revision=?
        AND r.tenant_id=? AND r.connection_id=? AND r.connection_revision=? AND r.base_generation=?
        AND r.state='staged' AND r.snapshot_sha256=? AND r.completed_at=? AND r.completed_at>?
        AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_runs newer
          WHERE newer.tenant_id=r.tenant_id AND newer.connection_id=r.connection_id
          AND newer.connection_revision=r.connection_revision AND newer.base_generation=r.base_generation
          AND newer.state IN ('staged','reviewed') AND
          (newer.started_at>r.started_at OR (newer.started_at=r.started_at AND newer.rowid>r.rowid))))`,
      [
        ...selected.values,
        localRevision,
        now,
        run.id,
        run.review_revision,
        run.tenant_id,
        run.connection_id,
        run.connection_revision,
        run.base_generation,
        run.snapshot_sha256,
        run.completed_at,
        now - SNAPSHOT_AGE,
      ],
    ),
    db
      .prepare(
        `INSERT INTO xpm_catalogue_client_links
        (tenant_id,client_uuid,client_id,created_by,created_at,last_seen_run_id,last_seen_at)
      SELECT ?,i.xpm_uuid,c.id,?,?,i.run_id,? FROM json_each(?) q
      CROSS JOIN xpm_catalogue_items i ON i.run_id=? AND i.kind='client' AND i.xpm_uuid=(q.value->>'$.uuid')
      CROSS JOIN clients c ON c.id=(q.value->>'$.localId') AND c.active=1
      WHERE ${CLIENT_FP('c')}=(q.value->>'$.fingerprint')`,
      )
      .bind(run.tenant_id, actor.id, now, now, batch, run.id),
    // No upserts. Any existing local or remote identity aborts the entire batch.
    db
      .prepare(
        `INSERT INTO xpm_catalogue_decisions
      (run_id,kind,xpm_uuid,action,local_id,local_fingerprint,decided_by,decided_at)
      SELECT ?,'client',q.value->>'$.uuid','existing',q.value->>'$.localId',q.value->>'$.fingerprint',?,?
      FROM json_each(?) q`,
      )
      .bind(run.id, actor.id, now, batch),
    guard(
      db,
      `(SELECT COUNT(*) FROM json_each(?) q
      CROSS JOIN xpm_catalogue_client_links l ON l.tenant_id=? AND l.client_uuid=(q.value->>'$.uuid')
        AND l.client_id=(q.value->>'$.localId') AND l.last_seen_run_id=?
      CROSS JOIN xpm_catalogue_decisions d ON d.run_id=l.last_seen_run_id AND d.kind='client'
        AND d.xpm_uuid=l.client_uuid AND d.action='existing' AND d.local_id=l.client_id)=?`,
      [batch, run.tenant_id, run.id, links.length],
    ),
    // The identity inventory changed without modifying client or job rows. Invalidate
    // other previews and bulk proposals just as a local inventory revision would.
    db
      .prepare(
        'UPDATE xpm_catalogue_control SET local_revision=local_revision+1,updated_at=? WHERE id=1',
      )
      .bind(now),
    db
      .prepare(
        `UPDATE xpm_catalogue_runs SET review_revision=review_revision+1,state='staged',
      preview_hash=NULL,preview_json=NULL,preview_local_revision=NULL,reviewed_by=NULL,reviewed_at=NULL
      WHERE id=? OR (state='reviewed' AND preview_local_revision=?)`,
      )
      .bind(run.id, localRevision),
    event(
      db,
      actor,
      run,
      'clients_linked_for_reports',
      { count: links.length, planHash, reviewRevision: run.review_revision, localRevision },
      now,
    ),
  ]);
  return summary(db, await loadRun(db, run.id));
}

async function validatedPlan(db: D1Database, run: CatalogueRun, held?: DeferredPlan) {
  const inventory = await db
    .prepare(
      `SELECT
    (SELECT COUNT(*) FROM xpm_catalogue_items WHERE run_id=? AND kind='client') AS clients,
    (SELECT COUNT(*) FROM xpm_catalogue_items WHERE run_id=? AND kind='job') AS jobs,
    (SELECT COUNT(*) FROM xpm_catalogue_decisions WHERE run_id=?) AS decisions,
    (SELECT COUNT(*) FROM sync_runs WHERE status='running') AS legacyRuns,
    (SELECT COUNT(*) FROM xpm_catalogue_unresolved_projects) AS unresolvedProjects`,
    )
    .bind(run.id, run.id, run.id)
    .first<{
      clients: number;
      jobs: number;
      decisions: number;
      legacyRuns: number;
      unresolvedProjects: number;
    }>();
  if (
    !inventory ||
    inventory.clients !== run.client_count ||
    inventory.jobs !== run.job_count ||
    inventory.decisions !== (held?.preview.visibleClientCount ?? run.client_count) + run.job_count
  )
    problem(
      'CATALOGUE_UNRESOLVED',
      'Every staged client and job needs an explicit mapping or creation decision.',
    );
  if (!inventory.clients)
    problem('CATALOGUE_EMPTY', 'An empty client snapshot cannot activate the catalogue.');
  if (inventory.legacyRuns)
    problem(
      'LEGACY_SYNC_RUNNING',
      'A legacy catalogue sync is still running. Resolve it before promotion.',
    );
  if (inventory.unresolvedProjects)
    problem(
      'PROJECTS_DELIVERY_UNRESOLVED',
      'Resolve in-flight or uncertain Projects deliveries before switching the catalogue. Unsent approvals will remain frozen after cutover.',
    );
  const staleBulkCreate = await db
    .prepare(
      `SELECT 1 FROM xpm_catalogue_decisions d
      JOIN xpm_catalogue_items i USING(run_id,kind,xpm_uuid)
      LEFT JOIN xpm_catalogue_decisions parent ON parent.run_id=i.run_id AND parent.kind='client' AND parent.xpm_uuid=i.parent_uuid
      JOIN xpm_catalogue_control c ON c.id=1
      WHERE d.run_id=? AND d.action='create' AND d.local_fingerprint IS NOT NULL
      AND d.local_fingerprint IS NOT json_array(?,c.local_revision,CASE WHEN d.kind='job' THEN parent.local_id ELSE NULL END)
      LIMIT 1`,
    )
    .bind(run.id, BULK_CREATE_REVIEW)
    .first();
  if (staleBulkCreate)
    problem(
      'CATALOGUE_RECONCILIATION_CHANGED',
      'The local catalogue or a reviewed parent changed after bulk creation was approved. Refresh reconciliation and review the affected records again.',
    );
  const clientConflict = await db
    .prepare(
      `SELECT 1 FROM xpm_catalogue_items i
    JOIN xpm_catalogue_decisions d USING(run_id,kind,xpm_uuid)
    LEFT JOIN clients c ON c.id=d.local_id
    LEFT JOIN xpm_catalogue_client_links existing ON existing.client_id=d.local_id
    LEFT JOIN xpm_catalogue_client_links remote ON remote.tenant_id=? AND remote.client_uuid=i.xpm_uuid
    WHERE i.run_id=? AND i.kind='client' AND (
      (d.action='create' AND (c.id IS NOT NULL OR EXISTS(SELECT 1 FROM clients WHERE external_id='xpm:'||?||':client:'||i.xpm_uuid)))
      OR (d.action<>'create' AND (c.id IS NULL OR d.local_fingerprint IS NOT ${CLIENT_FP('c')}))
      OR (existing.client_id IS NOT NULL AND (existing.tenant_id<>? OR existing.client_uuid<>i.xpm_uuid))
      OR (remote.client_id IS NOT NULL AND remote.client_id<>d.local_id)
      OR (d.action='existing' AND remote.client_id IS NULL)) LIMIT 1`,
    )
    .bind(run.tenant_id, run.id, run.tenant_id, run.tenant_id)
    .first();
  if (clientConflict)
    problem(
      'CATALOGUE_MAPPING_CONFLICT',
      'A client mapping changed, conflicts with an existing identity or needs review again.',
    );
  const jobConflict = await db
    .prepare(
      `SELECT 1 FROM xpm_catalogue_items i
    JOIN xpm_catalogue_decisions d USING(run_id,kind,xpm_uuid)
    LEFT JOIN xpm_catalogue_decisions parent ON parent.run_id=i.run_id AND parent.kind='client' AND parent.xpm_uuid=i.parent_uuid
    LEFT JOIN jobs j ON j.id=d.local_id
    LEFT JOIN xpm_catalogue_job_links existing ON existing.job_id=d.local_id
    LEFT JOIN xpm_catalogue_job_links remote ON remote.tenant_id=? AND remote.job_uuid=i.xpm_uuid
    WHERE i.run_id=? AND i.kind='job' AND (
      parent.local_id IS NULL
      OR (d.action='create' AND (j.id IS NOT NULL OR EXISTS(SELECT 1 FROM jobs WHERE external_id='xpm:'||?||':job:'||i.xpm_uuid)))
      OR (d.action<>'create' AND (j.id IS NULL OR j.client_id<>parent.local_id OR d.local_fingerprint IS NOT ${JOB_FP('j')}))
      OR (existing.job_id IS NOT NULL AND (existing.tenant_id<>? OR existing.job_uuid<>i.xpm_uuid OR existing.client_uuid<>i.parent_uuid))
      OR (remote.job_id IS NOT NULL AND remote.job_id<>d.local_id)
      OR (d.action='existing' AND remote.job_id IS NULL)) LIMIT 1`,
    )
    .bind(run.tenant_id, run.id, run.tenant_id, run.tenant_id)
    .first();
  if (jobConflict)
    problem(
      'CATALOGUE_MAPPING_CONFLICT',
      'A job mapping changed or belongs to another client. Jobs are never silently reparented.',
    );
  const decisions = (
    await db
      .prepare(
        'SELECT kind,xpm_uuid,action,local_id FROM xpm_catalogue_decisions WHERE run_id=? ORDER BY kind,xpm_uuid',
      )
      .bind(run.id)
      .all<{ kind: CatalogueKind; xpm_uuid: string; action: string; local_id: string }>()
  ).results;
  const counts: PromotionCounts = {
    clientsCreated: 0,
    clientsUpdated: 0,
    jobsCreated: 0,
    jobsUpdated: 0,
    clientsArchived: 0,
    jobsArchived: 0,
  };
  for (const decision of decisions) {
    if (decision.kind === 'client')
      counts[decision.action === 'create' ? 'clientsCreated' : 'clientsUpdated']++;
    else counts[decision.action === 'create' ? 'jobsCreated' : 'jobsUpdated']++;
  }
  const unmatched = await db
    .prepare(
      `SELECT
    (SELECT COUNT(*) FROM clients WHERE id NOT IN(SELECT local_id FROM xpm_catalogue_decisions WHERE run_id=? AND kind='client')) AS clients,
    (SELECT COUNT(*) FROM jobs WHERE id NOT IN(SELECT local_id FROM xpm_catalogue_decisions WHERE run_id=? AND kind='job')) AS jobs`,
    )
    .bind(run.id, run.id)
    .first<{ clients: number; jobs: number }>();
  return {
    decisions,
    counts,
    unmappedLocalClients: unmatched!.clients,
    unmappedLocalJobs: unmatched!.jobs,
  };
}

async function buildPreview(
  run: CatalogueRun,
  localRevision: number,
  plan: Awaited<ReturnType<typeof validatedPlan>>,
  issuedAt: number,
  held?: DeferredPlan,
): Promise<CataloguePreview> {
  const hash = await sha256(
    JSON.stringify({
      runId: run.id,
      tenantId: run.tenant_id,
      connectionId: run.connection_id,
      connectionRevision: run.connection_revision,
      snapshotSha256: run.snapshot_sha256,
      generation: run.base_generation,
      localRevision,
      reviewRevision: run.review_revision,
      decisions: plan.decisions,
      issuedAt,
      ...held?.preview,
    }),
  );
  const hold = held ? ` HOLD ${held.preview.deferredClients.length}` : '';
  return {
    runId: run.id,
    tenantId: run.tenant_id,
    generation: run.base_generation,
    localRevision,
    reviewRevision: run.review_revision,
    counts: plan.counts,
    unmappedLocalClients: plan.unmappedLocalClients,
    unmappedLocalJobs: plan.unmappedLocalJobs,
    ...held?.preview,
    previewHash: hash,
    confirmation: `PROMOTE XPM ${run.tenant_id}${hold} ${hash.slice(0, 12).toUpperCase()}`,
    expiresAt: Math.min(issuedAt + PREVIEW_AGE, run.completed_at! + SNAPSHOT_AGE),
  };
}

export async function previewCatalogue(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  input: { expectedReviewRevision: number; deferredClientUuids?: string[] },
  now = Date.now(),
  url?: string,
): Promise<CataloguePreview> {
  const run = await editableCatalogueRun(env, actor, id, now);
  id = run.id;
  if (integer(input.expectedReviewRevision) !== run.review_revision)
    problem('CATALOGUE_REVIEW_CHANGED', 'Refresh the current mapping review.');
  let held: DeferredPlan | undefined;
  if (input.deferredClientUuids !== undefined) {
    requireDeferrals(env, url);
    held = await deferredPlan(env, run, input.deferredClientUuids, now);
  }
  const state = await catalogueSource(env.DB),
    plan = await validatedPlan(env.DB, run, held);
  const preview = await buildPreview(run, state.local_revision, plan, now, held);
  const hash = preview.previewHash;
  const selected = fence(run);
  await atomic(env.DB, [
    guard(
      env.DB,
      `${selected.sql} AND ${NO_LEGACY_RUN} AND ${NO_UNRESOLVED_PROJECTS}
      AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND local_revision=?)
      AND EXISTS(SELECT 1 FROM xpm_catalogue_runs WHERE id=? AND review_revision=? AND state IN ('staged','reviewed'))`,
      [...selected.values, state.local_revision, id, run.review_revision],
    ),
    ...(held ? [guard(env.DB, held.sql, held.values)] : []),
    env.DB.prepare(
      `UPDATE xpm_catalogue_runs SET state='reviewed',preview_hash=?,preview_local_revision=?,preview_json=?,reviewed_by=?,reviewed_at=? WHERE id=?`,
    ).bind(hash, state.local_revision, JSON.stringify(preview), actor.id, now, id),
    event(
      env.DB,
      actor,
      run,
      'promotion_previewed',
      { previewHash: hash, ...plan.counts, ...held?.audit },
      now,
    ),
  ]);
  return preview;
}

export async function promoteCatalogue(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  input: { previewHash: string; confirmation: string },
  now = Date.now(),
  url?: string,
) {
  enabled(env, actor);
  let run = await loadRun(env.DB, id);
  id = run.id;
  if (
    typeof input.previewHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.previewHash) ||
    typeof input.confirmation !== 'string'
  )
    problem('CATALOGUE_INPUT', 'Confirm the exact server-generated promotion preview.', 400);
  const preview = storedPreview(run);
  if (
    !preview ||
    input.previewHash !== run.preview_hash ||
    input.previewHash !== preview.previewHash ||
    input.confirmation !== preview.confirmation
  )
    problem(
      'CATALOGUE_REVIEW_CHANGED',
      'Confirm the current promotion preview before applying it.',
    );
  if (preview.deferredClients !== undefined) requireDeferrals(env, url);
  if (run.state === 'applied')
    return {
      runId: id,
      generation: run.base_generation + 1,
      source: 'xpm' as const,
      counts: preview.counts,
      alreadyApplied: true,
    };
  run = await editableCatalogueRun(env, actor, id, now);
  if (run.state !== 'reviewed' || run.reviewed_at === null || preview.expiresAt <= now)
    problem('CATALOGUE_EXPIRED', 'Generate a fresh promotion preview.');
  let held: DeferredPlan | undefined;
  if (preview.deferredClients !== undefined) {
    if (!Array.isArray(preview.deferredClients))
      problem('CATALOGUE_REVIEW_CHANGED', 'Generate a fresh promotion preview.');
    held = await deferredPlan(
      env,
      run,
      preview.deferredClients.map((item) => item?.xpmUuid),
      now,
    );
  }
  const state = await catalogueSource(env.DB),
    plan = await validatedPlan(env.DB, run, held);
  const expected = await buildPreview(run, state.local_revision, plan, run.reviewed_at, held);
  if (
    state.local_revision !== preview.localRevision ||
    run.preview_local_revision !== preview.localRevision ||
    run.preview_hash !== input.previewHash ||
    expected.previewHash !== input.previewHash ||
    JSON.stringify(expected) !== run.preview_json
  )
    problem(
      'CATALOGUE_REVIEW_CHANGED',
      'Local catalogue records or reviewed mappings changed. Generate a new preview.',
    );
  const visibleClients = held?.preview.visibleClientCount ?? run.client_count;
  const selected = fence(run),
    generation = run.base_generation + 1;
  const itemJoin = `FROM xpm_catalogue_items i JOIN xpm_catalogue_decisions d USING(run_id,kind,xpm_uuid)`;
  await atomic(env.DB, [
    guard(
      env.DB,
      `${selected.sql} AND ${NO_LEGACY_RUN} AND ${NO_UNRESOLVED_PROJECTS}
      AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND local_revision=? AND promotion_run_id IS NULL)
      AND EXISTS(SELECT 1 FROM xpm_catalogue_runs WHERE id=? AND state='reviewed' AND preview_hash=? AND review_revision=?
        AND completed_at>? AND reviewed_at>? AND preview_json=? AND preview_local_revision=?)
      AND (SELECT COUNT(*) FROM xpm_catalogue_items WHERE run_id=?)=?
      AND (SELECT COUNT(*) FROM xpm_catalogue_decisions WHERE run_id=?)=?`,
      [
        ...selected.values,
        preview.localRevision,
        id,
        input.previewHash,
        run.review_revision,
        now - SNAPSHOT_AGE,
        now - PREVIEW_AGE,
        run.preview_json,
        preview.localRevision,
        id,
        run.client_count + run.job_count,
        id,
        visibleClients + run.job_count,
      ],
    ),
    ...(held ? [guard(env.DB, held.sql, held.values)] : []),
    env.DB.prepare('UPDATE xpm_catalogue_control SET promotion_run_id=? WHERE id=1').bind(id),
    env.DB.prepare(
      `INSERT INTO clients(id,external_id,source,name,client_code,export_code,manager_name,partner_name,active,created_at,updated_at,synced_at)
      SELECT d.local_id,'xpm:'||?||':client:'||i.xpm_uuid,'xero',json_extract(i.data_json,'$.name'),json_extract(i.data_json,'$.clientCode'),
      json_extract(i.data_json,'$.exportCode'),NULL,NULL,1,?,?,? ${itemJoin} WHERE i.run_id=? AND i.kind='client' AND d.action='create'`,
    ).bind(run.tenant_id, now, now, now, id),
    env.DB.prepare(
      `UPDATE clients SET name=json_extract(i.data_json,'$.name'),
      client_code=COALESCE(json_extract(i.data_json,'$.clientCode'),clients.client_code),
      export_code=COALESCE(json_extract(i.data_json,'$.exportCode'),clients.export_code),active=1,updated_at=?,synced_at=?
      ${itemJoin} WHERE i.run_id=? AND i.kind='client' AND d.action<>'create' AND clients.id=d.local_id`,
    ).bind(now, now, id),
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_client_links
      SELECT ?,i.xpm_uuid,d.local_id,?,?,?,? ${itemJoin} WHERE i.run_id=? AND i.kind='client'
      ON CONFLICT(tenant_id,client_uuid) DO UPDATE SET last_seen_run_id=excluded.last_seen_run_id,last_seen_at=excluded.last_seen_at`,
    ).bind(run.tenant_id, actor.id, now, id, now, id),
    env.DB.prepare(
      `INSERT INTO jobs(id,external_id,client_id,source,name,job_code,status,active,default_billable,created_at,updated_at,synced_at)
      SELECT d.local_id,'xpm:'||?||':job:'||i.xpm_uuid,parent.local_id,'xero',json_extract(i.data_json,'$.name'),
      json_extract(i.data_json,'$.jobNumber'),json_extract(i.data_json,'$.state'),1,1,?,?,? ${itemJoin}
      JOIN xpm_catalogue_decisions parent ON parent.run_id=i.run_id AND parent.kind='client' AND parent.xpm_uuid=i.parent_uuid
      WHERE i.run_id=? AND i.kind='job' AND d.action='create'`,
    ).bind(run.tenant_id, now, now, now, id),
    env.DB.prepare(
      `UPDATE jobs SET name=json_extract(i.data_json,'$.name'),job_code=json_extract(i.data_json,'$.jobNumber'),
      status=COALESCE(json_extract(i.data_json,'$.state'),jobs.status),active=1,updated_at=?,synced_at=?
      ${itemJoin} WHERE i.run_id=? AND i.kind='job' AND d.action<>'create' AND jobs.id=d.local_id`,
    ).bind(now, now, id),
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_job_links
      SELECT ?,i.xpm_uuid,d.local_id,i.parent_uuid,json_extract(i.data_json,'$.jobNumber'),?,?,?,? ${itemJoin}
      WHERE i.run_id=? AND i.kind='job'
      ON CONFLICT(tenant_id,job_uuid) DO UPDATE SET job_number=excluded.job_number,last_seen_run_id=excluded.last_seen_run_id,last_seen_at=excluded.last_seen_at`,
    ).bind(run.tenant_id, actor.id, now, id, now, id),
    env.DB.prepare(
      "UPDATE xpm_catalogue_runs SET state='applied',applied_by=?,applied_at=? WHERE id=?",
    ).bind(actor.id, now, id),
    env.DB.prepare(
      `UPDATE xpm_catalogue_control SET source='xpm',tenant_id=?,generation=?,active_run_id=?,promotion_run_id=NULL,updated_at=? WHERE id=1`,
    ).bind(run.tenant_id, generation, id, now),
    event(
      env.DB,
      actor,
      run,
      'catalogue_promoted',
      { generation, previewHash: input.previewHash, ...plan.counts, ...held?.audit },
      now,
    ),
    guard(
      env.DB,
      `EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='xpm' AND tenant_id=? AND generation=? AND active_run_id=? AND promotion_run_id IS NULL)
      AND (SELECT COUNT(*) FROM xpm_catalogue_client_links WHERE last_seen_run_id=?)=?
      AND (SELECT COUNT(*) FROM xpm_catalogue_job_links WHERE last_seen_run_id=?)=?`,
      [run.tenant_id, generation, id, id, visibleClients, id, run.job_count],
    ),
    // Some report links may already name this run. Check the actual approved identities
    // and active clients as well as the total before committing the first partial switch.
    ...(held
      ? [
          guard(
            env.DB,
            `(SELECT COUNT(*) FROM xpm_catalogue_client_links l
              JOIN xpm_catalogue_decisions d ON d.run_id=l.last_seen_run_id AND d.kind='client'
                AND d.xpm_uuid=l.client_uuid AND d.local_id=l.client_id
              JOIN clients c ON c.id=l.client_id AND c.active=1
              WHERE l.tenant_id=? AND l.last_seen_run_id=?)=?`,
            [run.tenant_id, id, visibleClients],
          ),
        ]
      : []),
  ]);
  return {
    runId: id,
    generation,
    source: 'xpm' as const,
    counts: plan.counts,
    alreadyApplied: false,
  };
}
