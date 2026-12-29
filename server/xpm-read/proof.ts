import { accessToken, connection, parsePracticeChoices } from './oauth';
import {
  boundedJson,
  CONNECTIONS_URL,
  proofEnvelope,
  requireSuccess,
  retrySeconds,
  send,
} from './http';
import {
  requireAdmin,
  requireEnabled,
  requireUuid,
  REQUIRED_SCOPES,
  XPM_READ_SCOPES,
  XpmReadProblem,
  type XpmActor,
  type XpmReadEnv,
} from './types';

// No caller-supplied URLs, methods, fields, pagination links or payloads.
// Empty fields= is the documented minimum-data projection. This is NOT a catalogue sync.
const ENDPOINTS = {
  connections: CONNECTIONS_URL,
  clients: 'https://api.xero.com/practicemanager/3.1/client.api/paged-list?fields=',
  jobs: 'https://api.xero.com/practicemanager/3.1/job.api/current?fields=',
} as const;
type ReadAuth = Awaited<ReturnType<typeof accessToken>>;

async function stillSelected(env: XpmReadEnv, auth: ReadAuth, now: number): Promise<void> {
  const current = await env.DB.prepare(
    `SELECT id,throttle_until FROM xpm_read_connection
    WHERE id=1 AND connected=1 AND reconnect_required=0 AND tenant_id=? AND connection_id=? AND connection_revision=?`,
  )
    .bind(auth.tenantId, auth.connectionId, auth.connectionRevision)
    .first<{ id: number; throttle_until: number }>();
  if (!current)
    throw new XpmReadProblem(
      'CONNECTION_CHANGED',
      'The selected XPM practice changed. Check status before another proof.',
      409,
    );
  if (current.throttle_until > now)
    throw new XpmReadProblem(
      'RATE_LIMIT',
      'Xero reads are paused until the retry time.',
      429,
      Math.ceil((current.throttle_until - now) / 1000),
    );
}

async function proofGet(
  env: XpmReadEnv,
  auth: ReadAuth,
  resource: keyof typeof ENDPOINTS,
  fetcher: typeof fetch,
  clock: () => number,
) {
  await stillSelected(env, auth, clock());
  const response = await send(fetcher, ENDPOINTS[resource], {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.token}`,
      Accept: 'application/json',
      ...(resource === 'connections'
        ? {}
        : {
            'Xero-Tenant-Id': auth.tenantId,
            'Content-Type': 'application/json',
          }),
    },
  });
  const receivedAt = clock();
  if (response.status === 429)
    await env.DB.prepare(
      'UPDATE xpm_read_connection SET throttle_until=MAX(throttle_until,?) WHERE id=1 AND connection_revision=?',
    )
      .bind(receivedAt + retrySeconds(response, receivedAt) * 1000, auth.connectionRevision)
      .run();
  if (response.status === 401)
    await env.DB.prepare(
      'UPDATE xpm_read_connection SET expires_at=0 WHERE id=1 AND connection_revision=? AND token_revision=?',
    )
      .bind(auth.connectionRevision, auth.tokenRevision)
      .run();
  requireSuccess(response, receivedAt);
  return boundedJson(response);
}

export async function runReadProof(
  env: XpmReadEnv,
  actor: XpmActor,
  input: { tenantId: string; expectedRevision: number },
  fetcher: typeof fetch = fetch,
  clockOrNow: (() => number) | number = Date.now,
) {
  requireAdmin(actor);
  requireEnabled(env);
  const clock = typeof clockOrNow === 'number' ? () => clockOrNow : clockOrNow;
  const now = clock();
  const tenantId = requireUuid(input.tenantId);
  const current = await connection(env);
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    current?.tenant_id !== tenantId ||
    current?.connection_revision !== input.expectedRevision
  )
    throw new XpmReadProblem(
      'CONNECTION_CHANGED',
      'Use the current server-confirmed practice and connection revision.',
      409,
    );
  const auth = await accessToken(env, fetcher, clock);
  if (auth.tenantId !== tenantId || auth.connectionRevision !== input.expectedRevision)
    throw new XpmReadProblem(
      'CONNECTION_CHANGED',
      'The XPM connection changed before the read proof.',
      409,
    );
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO xpm_read_proofs
    (id,actor_id,tenant_id,connection_revision,scopes_json,allowed_scopes_json,required_scopes_json,scope_evidence,status,started_at)
    VALUES(?,?,?,?,?,?,?,?,'running',?)`,
  )
    .bind(
      id,
      actor.id,
      tenantId,
      auth.connectionRevision,
      JSON.stringify(auth.scopes),
      JSON.stringify(XPM_READ_SCOPES),
      JSON.stringify(REQUIRED_SCOPES),
      auth.scopeEvidence,
      now,
    )
    .run();
  try {
    const choices = parsePracticeChoices(await proofGet(env, auth, 'connections', fetcher, clock));
    if (
      !choices.some(
        (choice) => choice.tenantId === tenantId && choice.connectionId === auth.connectionId,
      )
    ) {
      await env.DB.prepare(
        'UPDATE xpm_read_connection SET reconnect_required=1 WHERE id=1 AND connection_revision=?',
      )
        .bind(auth.connectionRevision)
        .run();
      throw new XpmReadProblem(
        'PRACTICE_REVOKED',
        'The selected Practice Manager connection is no longer available.',
        409,
      );
    }
    const clients = proofEnvelope(await proofGet(env, auth, 'clients', fetcher, clock), 'clients');
    const jobs = proofEnvelope(await proofGet(env, auth, 'jobs', fetcher, clock), 'jobs');
    const saved = await env.DB.prepare(
      `UPDATE xpm_read_proofs SET status='completed',client_count=?,job_count=?,client_pagination=?,job_pagination=?,finished_at=?
      WHERE id=? AND EXISTS(SELECT 1 FROM xpm_read_connection WHERE id=1 AND connected=1 AND reconnect_required=0 AND tenant_id=? AND connection_revision=?)
      RETURNING id`,
    )
      .bind(
        clients.count,
        jobs.count,
        Number(clients.paginationPresent),
        Number(jobs.paginationPresent),
        clock(),
        id,
        tenantId,
        auth.connectionRevision,
      )
      .first();
    if (!saved)
      throw new XpmReadProblem(
        'CONNECTION_CHANGED',
        'The XPM connection changed during the read proof.',
        409,
      );
    return {
      id,
      status: 'completed',
      readOnly: true,
      tenantId,
      tenantType: 'PRACTICEMANAGER',
      connectionRevision: auth.connectionRevision,
      allowedScopes: [...XPM_READ_SCOPES],
      grantedScopes: auth.scopes,
      requiredScopes: [...REQUIRED_SCOPES],
      scopeEvidence: auth.scopeEvidence,
      clients,
      jobs,
      coverage: 'bounded-response-only',
      catalogueComplete: false,
      entityFieldsValidated: false,
      minimalProjectionVerified: true,
      paginationFollowed: false,
    };
  } catch (error) {
    await env.DB.prepare(
      "UPDATE xpm_read_proofs SET status='failed',error_code=?,finished_at=? WHERE id=? AND status='running'",
    )
      .bind(error instanceof XpmReadProblem ? error.code : 'INTERNAL', clock(), id)
      .run();
    throw error;
  }
}
