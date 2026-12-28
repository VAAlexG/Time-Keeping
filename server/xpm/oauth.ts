import { decodeJwt } from 'jose';
import { base64, decrypt, encrypt, randomSecret, sha256, unbase64 } from '../xero/crypto';
import { boundedJson, CONNECTIONS_URL, requireSuccess, send, TOKEN_URL } from '../xpm-read/http';
import {
  record,
  requireAdmin,
  requireEnabled,
  requireUuid,
  verifiedScopes,
  runtimeScopes,
  XpmGrantScopeProblem,
  XpmProblem,
  type PracticeChoice,
  type XpmConnection,
  type TokenSet,
  type XpmActor,
  type XpmEnv,
} from './types';

const CALLBACK = '/api/xpm/oauth/callback';
const TEN_MINUTES = 600_000;
const RESET_PREFIX = 'reset.';
const CATALOGUE_PREFIX = 'catalogue.';
const REVOCATION_URL = 'https://identity.xero.com/connect/revocation';
const tokenContext = (tenantId: string) => `timekeeper:xpm:tenant:${tenantId}:v1`;
const pendingContext = (stateHash: string) => `timekeeper:xpm:pending:${stateHash}:v1`;

interface Pending {
  state_hash: string;
  actor_id: string;
  actor_email: string;
  base_revision: number;
  pending_id: string;
  selection_expires_at: number;
  encrypted_tokens: string;
  token_expires_at: number;
  scopes_json: string;
  choices_json: string;
}

export function connection(env: XpmEnv): Promise<XpmConnection | null> {
  return env.DB.prepare('SELECT * FROM xpm_connection WHERE id=1').first<XpmConnection>();
}

function event(env: XpmEnv, actor: XpmActor, action: string, tenantId: string | null, now: number) {
  return env.DB.prepare('INSERT INTO xpm_events VALUES(?,?,?,?,?)').bind(
    crypto.randomUUID(),
    actor.id,
    action,
    tenantId,
    now,
  );
}

function config(env: XpmEnv): string {
  requireEnabled(env);
  if (!env.XPM_CLIENT_ID || !env.XPM_CLIENT_SECRET || !env.XPM_REDIRECT_URI)
    throw new XpmProblem(
      'CONFIGURATION',
      'The separate runtime XPM credentials and callback must be configured.',
      503,
    );
  let redirect: URL;
  try {
    redirect = new URL(env.XPM_REDIRECT_URI);
    if (unbase64(env.XPM_TOKEN_KEY ?? '').length !== 32) throw new Error('key');
  } catch {
    throw new XpmProblem(
      'CONFIGURATION',
      'The runtime XPM callback or independent encryption key is invalid.',
      503,
    );
  }
  if (
    redirect.protocol !== 'https:' ||
    redirect.pathname !== CALLBACK ||
    redirect.search ||
    redirect.hash ||
    redirect.username ||
    redirect.password
  )
    throw new XpmProblem(
      'CONFIGURATION',
      `Use the exact HTTPS app callback ending ${CALLBACK}.`,
      503,
    );
  return redirect.href;
}

/** Recovery is explicitly enabled only on the isolated, disconnected test deployment. */
async function consentResetAvailable(env: XpmEnv, now: number): Promise<boolean> {
  if (
    env.XPM_CATALOGUE_ONLY === 'true' ||
    env.XPM_CONSENT_RESET_ENABLED !== 'true' ||
    env.XPM_ENABLED !== 'true' ||
    env.XPM_CATALOGUE_ENABLED !== 'false' ||
    env.XPM_TIME_ENABLED !== 'false' ||
    env.XPM_READ_ENABLED !== 'false' ||
    env.XERO_ENABLED !== 'false'
  )
    return false;
  const row = await env.DB.prepare(
    `SELECT (
      EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND connected=0 AND encrypted_tokens IS NULL)
      AND EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy' AND generation=0)
      AND EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND paused=1 AND cutover_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM xpm_time_deliveries)
      AND NOT EXISTS(SELECT 1 FROM xpm_read_connection WHERE connected<>0)
      AND NOT EXISTS(SELECT 1 FROM xero_projects_connection WHERE connected<>0 OR paused<>1)
      AND NOT EXISTS(SELECT 1 FROM xpm_oauth_states WHERE pending_id IS NOT NULL AND selection_expires_at>?)
    ) AS allowed`,
  )
    .bind(now)
    .first<{ allowed: number }>();
  return row?.allowed === 1;
}

async function requireConsentReset(env: XpmEnv, now: number): Promise<void> {
  if (!(await consentResetAvailable(env, now)))
    throw new XpmProblem('RESET_DISABLED', 'Consent reset is unavailable here.', 409);
}

async function readTokens(
  value: string,
  key: string | undefined,
  context: string,
  catalogueOnly: boolean,
): Promise<TokenSet> {
  let tokens: unknown;
  try {
    tokens = await decrypt<unknown>(value, key, context);
  } catch {
    throw new XpmProblem(
      'TOKEN_STORAGE',
      'Stored XPM credentials could not be authenticated. Reconnect securely.',
      503,
    );
  }
  if (
    !record(tokens) ||
    typeof tokens.access_token !== 'string' ||
    !tokens.access_token ||
    typeof tokens.refresh_token !== 'string' ||
    !tokens.refresh_token ||
    !['token_response', 'access_token_claim', 'unchanged_refresh_grant'].includes(
      String(tokens.scopeEvidence),
    )
  )
    throw new XpmProblem('TOKEN_STORAGE', 'Stored XPM credentials are incomplete.', 503);
  verifiedScopes(tokens.scope, catalogueOnly);
  return tokens as unknown as TokenSet;
}

/** Claims are read only from the access token returned directly by Xero's token endpoint.
 * They are grant metadata, never a substitute for the application's Access JWT verification.
 */
function tokenGrant(body: Record<string, unknown>, catalogueOnly: boolean, previous?: TokenSet) {
  let claim: unknown;
  try {
    claim = decodeJwt(String(body.access_token)).scope;
  } catch {
    // An explicit token-response scope can still establish the grant for an opaque token.
  }
  const claimValue =
    claim === undefined || typeof claim === 'string'
      ? claim
      : Array.isArray(claim) && claim.every((item) => typeof item === 'string')
        ? claim.join(' ')
        : null;
  let responseScopes: string[] | null;
  let claimScopes: string[] | null;
  try {
    responseScopes = body.scope === undefined ? null : verifiedScopes(body.scope, catalogueOnly);
    claimScopes = claimValue === undefined ? null : verifiedScopes(claimValue, catalogueOnly);
  } catch (error) {
    if (error instanceof XpmProblem && error.code === 'SCOPE')
      throw new XpmGrantScopeProblem(body.scope, claimValue, false, catalogueOnly);
    throw error;
  }
  if (
    responseScopes &&
    claimScopes &&
    JSON.stringify(responseScopes) !== JSON.stringify(claimScopes)
  )
    throw new XpmGrantScopeProblem(body.scope, claimValue, true, catalogueOnly);
  const returnedScopes = responseScopes ?? claimScopes;
  if (previous && returnedScopes) {
    const previousScopes = verifiedScopes(previous.scope, catalogueOnly);
    if (returnedScopes.some((scope) => !previousScopes.includes(scope)))
      throw new XpmProblem(
        'SCOPE',
        'The refreshed XPM grant widened the verified permissions. Reconnect for review.',
        503,
      );
  }
  if (responseScopes)
    return { scope: responseScopes.join(' '), scopeEvidence: 'token_response' as const };
  if (claimScopes)
    return { scope: claimScopes.join(' '), scopeEvidence: 'access_token_claim' as const };
  // A catalogue-only rotation needs fresh scope evidence before a replacement
  // token is persisted. The original runtime keeps its unchanged-grant path.
  if (previous && !catalogueOnly)
    return {
      scope: verifiedScopes(previous.scope).join(' '),
      scopeEvidence: 'unchanged_refresh_grant' as const,
    };
  throw new XpmGrantScopeProblem(body.scope, claimValue, false, catalogueOnly);
}

async function exchange(
  env: XpmEnv,
  data: URLSearchParams,
  fetcher: typeof fetch,
  now: number,
  previous?: TokenSet,
  clock: () => number = () => now,
  resetConsent = false,
) {
  const response = await send(fetcher, TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${base64(new TextEncoder().encode(`${env.XPM_CLIENT_ID}:${env.XPM_CLIENT_SECRET}`))}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: data.toString(),
  });
  if ([400, 401, 403].includes(response.status)) {
    // Classify only fixed OAuth error codes for the initial callback. Never expose
    // provider descriptions, response bodies, tokens, authorization codes or credentials.
    if (data.get('grant_type') === 'authorization_code') {
      const rejection = await boundedJson(response, 4096).catch(() => null);
      if (record(rejection)) {
        switch (rejection.error) {
          case 'invalid_client':
            throw new XpmProblem('TOKEN_INVALID_CLIENT', 'Xero rejected the credentials.', 503);
          case 'invalid_grant':
            throw new XpmProblem('TOKEN_INVALID_GRANT', 'Xero rejected the code.', 503);
          case 'unauthorized_client':
            throw new XpmProblem('TOKEN_UNAUTHORIZED_CLIENT', 'Xero rejected the app.', 503);
          case 'unsupported_grant_type':
            throw new XpmProblem('TOKEN_GRANT_TYPE', 'Xero rejected the grant type.', 503);
        }
      }
    }
    throw new XpmProblem(
      'RECONNECT',
      'Xero rejected authorisation. Check the approved app and reconnect.',
      503,
    );
  }
  requireSuccess(response, clock());
  const body = await boundedJson(response, 64 * 1024);
  if (
    !record(body) ||
    typeof body.access_token !== 'string' ||
    !body.access_token ||
    typeof body.refresh_token !== 'string' ||
    !body.refresh_token ||
    String(body.token_type).toLowerCase() !== 'bearer' ||
    !Number.isSafeInteger(body.expires_in) ||
    Number(body.expires_in) <= 0 ||
    Number(body.expires_in) > 86400
  )
    throw new XpmProblem('TOKEN_RESPONSE', 'Xero returned an incomplete token response.', 503);
  let grant: ReturnType<typeof tokenGrant>;
  try {
    grant = tokenGrant(body, env.XPM_CATALOGUE_ONLY === 'true', previous);
  } catch (error) {
    if (
      !resetConsent ||
      previous ||
      data.get('grant_type') !== 'authorization_code' ||
      !(error instanceof XpmGrantScopeProblem) ||
      error.outcome !== 'scope-response-extra-accounting-claim-extra-accounting'
    )
      throw error;
    await requireConsentReset(env, clock());
    // The user explicitly requested revocation for this one-use OAuth state.
    // Never store or use the wider grant for data access; send only the refresh
    // token to Xero's fixed revocation endpoint, with no retries or redirects.
    const revoked = await send(fetcher, REVOCATION_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${base64(new TextEncoder().encode(`${env.XPM_CLIENT_ID}:${env.XPM_CLIENT_SECRET}`))}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: body.refresh_token }).toString(),
    }).catch(() => null);
    if (revoked?.body && !revoked.body.locked) {
      await revoked.body.cancel().catch(() => undefined);
    }
    if (revoked?.status !== 200)
      throw new XpmProblem('RESET_UNCONFIRMED', 'Xero did not confirm consent revocation.', 503);
    throw new XpmProblem('RESET_COMPLETE', 'Xero confirmed revocation. Reconnect normally.', 409);
  }
  return {
    tokens: {
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      ...grant,
    },
    expiresAt: now + Number(body.expires_in) * 1000,
  };
}

export async function practiceChoices(
  accessToken: string,
  fetcher: typeof fetch,
  now: number,
): Promise<PracticeChoice[]> {
  const response = await send(fetcher, CONNECTIONS_URL, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  requireSuccess(response, now);
  const body = await boundedJson(response);
  return parsePracticeChoices(body);
}

export function parsePracticeChoices(body: unknown): PracticeChoice[] {
  if (!Array.isArray(body) || body.length > 1000)
    throw new XpmProblem('CONNECTIONS', 'Xero returned an invalid connection list.', 502);
  const choices: PracticeChoice[] = [];
  const seen = new Set<string>();
  for (const item of body) {
    if (
      !record(item) ||
      typeof item.tenantType !== 'string' ||
      !(item.tenantName === null || typeof item.tenantName === 'string') ||
      (typeof item.tenantName === 'string' && item.tenantName.length > 240)
    )
      throw new XpmProblem('CONNECTIONS', 'Xero returned an incomplete connection.', 502);
    const connectionId = requireUuid(item.id),
      tenantId = requireUuid(item.tenantId);
    // /connections legitimately includes previous Accounting/HQ consents. They are never choices here.
    if (item.tenantType !== 'PRACTICEMANAGER') continue;
    if (seen.has(tenantId))
      throw new XpmProblem('CONNECTIONS', 'Xero returned ambiguous practice connections.', 502);
    seen.add(tenantId);
    choices.push({
      connectionId,
      tenantId,
      tenantName: item.tenantName as string | null,
      tenantType: 'PRACTICEMANAGER',
    });
  }
  return choices;
}

export async function beginConnection(
  env: XpmEnv,
  actor: XpmActor,
  origin: string,
  now = Date.now(),
  resetConsent = false,
) {
  requireAdmin(actor);
  if (resetConsent) await requireConsentReset(env, now);
  const redirect = config(env);
  if (new URL(redirect).origin !== origin)
    throw new XpmProblem('CONFIGURATION', 'The XPM callback must use this app origin.', 503);
  const current = await connection(env);
  if (!current)
    throw new XpmProblem(
      'MIGRATION',
      'Apply the runtime XPM authorisation migration before setup.',
      503,
    );
  const catalogueOnly = env.XPM_CATALOGUE_ONLY === 'true';
  const state =
    (catalogueOnly ? CATALOGUE_PREFIX : resetConsent ? RESET_PREFIX : '') + randomSecret();
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM xpm_oauth_states WHERE MAX(expires_at,COALESCE(selection_expires_at,0))<=?',
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO xpm_oauth_states
      (state_hash,actor_id,actor_email,redirect_uri,base_revision,expires_at,created_at)
      VALUES(?,?,?,?,?,?,?)`,
    ).bind(
      await sha256(state),
      actor.id,
      actor.email,
      redirect,
      current.connection_revision,
      now + TEN_MINUTES,
      now,
    ),
    event(env, actor, resetConsent ? 'oauth_reset_started' : 'oauth_started', null, now),
  ]);
  const url = new URL('https://login.xero.com/identity/connect/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: env.XPM_CLIENT_ID!,
    redirect_uri: redirect,
    scope: runtimeScopes(catalogueOnly).join(' '),
    state,
  }).toString();
  return { authorisationUrl: url.href };
}

export async function finishConnection(
  env: XpmEnv,
  actor: XpmActor,
  url: URL,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
) {
  requireAdmin(actor);
  const redirect = config(env);
  if (
    `${url.origin}${url.pathname}` !== redirect ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.getAll('code').length > 1
  )
    throw new XpmProblem('OAUTH_STATE', 'Invalid XPM callback.');
  const state = url.searchParams.get('state');
  if (
    !state ||
    state.length > 200 ||
    state.startsWith(CATALOGUE_PREFIX) !== (env.XPM_CATALOGUE_ONLY === 'true')
  )
    throw new XpmProblem('OAUTH_STATE', 'Start a new XPM authorisation request.');
  const stateHash = await sha256(state);
  const consumed = await env.DB.prepare(
    `UPDATE xpm_oauth_states SET consumed_at=?
    WHERE state_hash=? AND actor_id=? AND actor_email=? AND redirect_uri=? AND expires_at>?
      AND consumed_at IS NULL AND base_revision=(SELECT connection_revision FROM xpm_connection WHERE id=1)
    RETURNING base_revision`,
  )
    .bind(now, stateHash, actor.id, actor.email, redirect, now)
    .first<{ base_revision: number }>();
  if (!consumed)
    throw new XpmProblem(
      'OAUTH_STATE',
      'The request expired, was used, belongs to another administrator, or predates a connection change.',
    );
  if (url.searchParams.has('error'))
    throw new XpmProblem('CONSENT_DECLINED', 'XPM authorisation was not completed.');
  const code = url.searchParams.get('code');
  if (!code || code.length > 4096)
    throw new XpmProblem('OAUTH_CODE', 'Xero did not return a valid authorisation code.');
  const resetConsent = state.startsWith(RESET_PREFIX);
  if (resetConsent) await requireConsentReset(env, now);
  const grant = await exchange(
    env,
    new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect }),
    fetcher,
    now,
    undefined,
    undefined,
    resetConsent,
  ).catch(async (error: unknown) => {
    if (error instanceof XpmProblem && error.code === 'RESET_COMPLETE') {
      await event(env, actor, 'oauth_reset_confirmed', null, now).run();
    }
    throw error;
  });
  const choices = await practiceChoices(grant.tokens.access_token, fetcher, now);
  if (!choices.length)
    throw new XpmProblem(
      'NO_PRACTICE',
      'No Practice Manager tenant was authorised. Accounting and HQ connections cannot be selected.',
      409,
    );
  const pendingId = crypto.randomUUID();
  const saved = await env.DB.prepare(
    `UPDATE xpm_oauth_states
    SET pending_id=?,selection_expires_at=?,encrypted_tokens=?,token_expires_at=?,scopes_json=?,choices_json=?
    WHERE state_hash=? AND pending_id IS NULL
      AND base_revision=(SELECT connection_revision FROM xpm_connection WHERE id=1)
    RETURNING pending_id`,
  )
    .bind(
      pendingId,
      now + TEN_MINUTES,
      await encrypt(grant.tokens, env.XPM_TOKEN_KEY, pendingContext(stateHash)),
      grant.expiresAt,
      JSON.stringify(verifiedScopes(grant.tokens.scope, env.XPM_CATALOGUE_ONLY === 'true')),
      JSON.stringify(choices),
      stateHash,
    )
    .first();
  if (!saved)
    throw new XpmProblem(
      'CONNECTION_CHANGED',
      'The connection changed during authorisation. Start again.',
      409,
    );
  await event(env, actor, 'oauth_pending_practice_selection', null, now).run();
  return { pendingId, expiresAt: now + TEN_MINUTES, choices };
}

export async function selectPractice(
  env: XpmEnv,
  actor: XpmActor,
  input: { pendingId: string; tenantId: string; confirmation: string },
  now = Date.now(),
) {
  requireAdmin(actor);
  config(env);
  const pendingId = requireUuid(input.pendingId),
    tenantId = requireUuid(input.tenantId);
  if (input.confirmation !== tenantId)
    throw new XpmProblem('CONFIRM_PRACTICE', 'Confirm the exact selected practice UUID.');
  const pending = await env.DB.prepare(
    `SELECT * FROM xpm_oauth_states
    WHERE pending_id=? AND actor_id=? AND actor_email=? AND selection_expires_at>? AND token_expires_at>?
      AND base_revision=(SELECT connection_revision FROM xpm_connection WHERE id=1)`,
  )
    .bind(pendingId, actor.id, actor.email, now, now)
    .first<Pending>();
  if (!pending)
    throw new XpmProblem(
      'PENDING_SELECTION',
      'This selection expired or belongs to another administrator. Start again.',
      409,
    );
  const selected = (JSON.parse(pending.choices_json) as PracticeChoice[]).find(
    (item) => item.tenantId === tenantId && item.tenantType === 'PRACTICEMANAGER',
  );
  if (!selected)
    throw new XpmProblem(
      'PRACTICE',
      'Select a Practice Manager tenant from the server-confirmed choices.',
    );
  const activeCatalogue = await env.DB.prepare(
    'SELECT source,tenant_id FROM xpm_catalogue_control WHERE id=1',
  ).first<{ source: string; tenant_id: string | null }>();
  if (
    !activeCatalogue ||
    (activeCatalogue.source === 'xpm' && activeCatalogue.tenant_id !== tenantId)
  )
    throw new XpmProblem(
      'CATALOGUE_PRACTICE',
      'Reconnect the practice that owns the reviewed catalogue. Switching practice requires a separate migration review.',
      409,
    );
  const tokens = await readTokens(
    pending.encrypted_tokens,
    env.XPM_TOKEN_KEY,
    pendingContext(pending.state_hash),
    env.XPM_CATALOGUE_ONLY === 'true',
  );
  const encrypted = await encrypt(tokens, env.XPM_TOKEN_KEY, tokenContext(tenantId));
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO xpm_transaction_guard(id,asserted) VALUES(1,(
        EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND connection_revision=?) AND
        EXISTS(SELECT 1 FROM xpm_oauth_states WHERE pending_id=? AND actor_id=? AND actor_email=? AND selection_expires_at>?) AND
        EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND (source='legacy' OR tenant_id=?)))) ON CONFLICT(id) DO UPDATE SET asserted=excluded.asserted`,
      ).bind(pending.base_revision, pendingId, actor.id, actor.email, now, tenantId),
      env.DB.prepare(
        `UPDATE xpm_connection SET tenant_id=?,tenant_name=?,connection_id=?,encrypted_tokens=?,scopes_json=?,expires_at=?,
        connected=1,reconnect_required=0,connection_revision=connection_revision+1,token_revision=token_revision+1,
        refresh_lease_token=NULL,refresh_lease_until=0,throttle_until=0,updated_at=? WHERE id=1`,
      ).bind(
        tenantId,
        selected.tenantName,
        selected.connectionId,
        encrypted,
        JSON.stringify(verifiedScopes(tokens.scope, env.XPM_CATALOGUE_ONLY === 'true')),
        pending.token_expires_at,
        now,
      ),
      env.DB.prepare('DELETE FROM xpm_oauth_states'),
      event(env, actor, 'practice_selected_runtime', tenantId, now),
    ]);
  } catch {
    throw new XpmProblem(
      'CONNECTION_CHANGED',
      'The XPM selection changed. Check status and start again.',
      409,
    );
  }
  return {
    tenantId,
    tenantName: selected.tenantName,
    tenantType: 'PRACTICEMANAGER',
    readOnly: env.XPM_CATALOGUE_ONLY === 'true',
  };
}

export async function accessToken(
  env: XpmEnv,
  fetcher: typeof fetch = fetch,
  clockOrNow: (() => number) | number = Date.now,
) {
  const clock = typeof clockOrNow === 'number' ? () => clockOrNow : clockOrNow;
  const now = clock();
  config(env);
  const current = await connection(env);
  if (
    !current?.connected ||
    current.reconnect_required ||
    !current.tenant_id ||
    !current.encrypted_tokens
  )
    throw new XpmProblem(
      'RECONNECT',
      'Authorise and explicitly select a Practice Manager tenant.',
      409,
    );
  if (current.throttle_until > now)
    throw new XpmProblem(
      'RATE_LIMIT',
      'Xero reads are paused until the retry time.',
      429,
      Math.ceil((current.throttle_until - now) / 1000),
    );
  const tokens = await readTokens(
    current.encrypted_tokens,
    env.XPM_TOKEN_KEY,
    tokenContext(current.tenant_id),
    env.XPM_CATALOGUE_ONLY === 'true',
  );
  const result = (value: TokenSet, revision: number) => ({
    token: value.access_token,
    tenantId: current.tenant_id!,
    connectionId: current.connection_id!,
    connectionRevision: current.connection_revision,
    tokenRevision: revision,
    catalogueOnly: env.XPM_CATALOGUE_ONLY === 'true',
    scopes: verifiedScopes(value.scope, env.XPM_CATALOGUE_ONLY === 'true'),
    scopeEvidence: value.scopeEvidence,
  });
  if (current.expires_at > now + 60_000) return result(tokens, current.token_revision);
  const lease = crypto.randomUUID();
  const claimed = await env.DB.prepare(
    `UPDATE xpm_connection SET refresh_lease_token=?,refresh_lease_until=?
    WHERE id=1 AND connected=1 AND connection_revision=? AND token_revision=? AND refresh_lease_until<=? AND throttle_until<=? RETURNING id`,
  )
    .bind(lease, now + 60_000, current.connection_revision, current.token_revision, now, now)
    .first();
  if (!claimed)
    throw new XpmProblem(
      'REFRESH_BUSY',
      'Another request is refreshing XPM, or the connection changed.',
      409,
      5,
    );
  try {
    const refreshed = await exchange(
      env,
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }),
      fetcher,
      now,
      tokens,
      clock,
    );
    const saved = await env.DB.prepare(
      `UPDATE xpm_connection SET encrypted_tokens=?,scopes_json=?,expires_at=?,
      token_revision=token_revision+1,refresh_lease_token=NULL,refresh_lease_until=0,updated_at=?
      WHERE id=1 AND connected=1 AND connection_revision=? AND token_revision=? AND refresh_lease_token=? RETURNING token_revision`,
    )
      .bind(
        await encrypt(refreshed.tokens, env.XPM_TOKEN_KEY, tokenContext(current.tenant_id)),
        JSON.stringify(verifiedScopes(refreshed.tokens.scope, env.XPM_CATALOGUE_ONLY === 'true')),
        refreshed.expiresAt,
        now,
        current.connection_revision,
        current.token_revision,
        lease,
      )
      .first<{ token_revision: number }>();
    if (!saved)
      throw new XpmProblem(
        'CONNECTION_CHANGED',
        'The XPM connection changed while refreshing.',
        409,
      );
    return result(refreshed.tokens, saved.token_revision);
  } catch (error) {
    if (error instanceof XpmProblem && error.code === 'RATE_LIMIT')
      await env.DB.prepare(
        `UPDATE xpm_connection SET throttle_until=MAX(throttle_until,?)
        WHERE id=1 AND connected=1 AND connection_revision=? AND token_revision=? AND refresh_lease_token=?`,
      )
        .bind(
          clock() + error.retryAfterSeconds * 1000,
          current.connection_revision,
          current.token_revision,
          lease,
        )
        .run();
    if (
      error instanceof XpmProblem &&
      ['RECONNECT', 'SCOPE', 'TOKEN_RESPONSE'].includes(error.code)
    )
      await env.DB.prepare(
        'UPDATE xpm_connection SET reconnect_required=1 WHERE id=1 AND connection_revision=? AND token_revision=?',
      )
        .bind(current.connection_revision, current.token_revision)
        .run();
    throw error;
  } finally {
    await env.DB.prepare(
      'UPDATE xpm_connection SET refresh_lease_token=NULL,refresh_lease_until=0 WHERE id=1 AND refresh_lease_token=?',
    )
      .bind(lease)
      .run();
  }
}

/** Local credential removal only: no remote revocation or domain API writes. */
export async function disconnect(env: XpmEnv, actor: XpmActor, now = Date.now()) {
  requireAdmin(actor);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE xpm_connection SET tenant_id=NULL,tenant_name=NULL,connection_id=NULL,encrypted_tokens=NULL,scopes_json=NULL,
      connected=0,reconnect_required=0,expires_at=0,connection_revision=connection_revision+1,token_revision=token_revision+1,
      refresh_lease_token=NULL,refresh_lease_until=0,throttle_until=0,updated_at=? WHERE id=1`,
    ).bind(now),
    env.DB.prepare('DELETE FROM xpm_oauth_states'),
    event(env, actor, 'locally_disconnected', null, now),
  ]);
  return { disconnected: true, remoteConsentRevoked: false };
}

export async function status(env: XpmEnv, actor: XpmActor, now = Date.now()) {
  requireAdmin(actor);
  const catalogueOnly = env.XPM_CATALOGUE_ONLY === 'true';
  const base = {
    readOnly: catalogueOnly,
    allowedScopes: [...runtimeScopes(catalogueOnly)],
    purpose: catalogueOnly ? 'catalogue-only' : 'catalogue-and-reviewed-time',
    automaticWrites: false,
  };
  if (env.XPM_ENABLED !== 'true')
    return { ...base, enabled: false, configured: false, connection: null, pending: [] };
  let configured = true;
  try {
    config(env);
  } catch {
    configured = false;
  }
  const current = await connection(env);
  function matchingScopes(json: string | null) {
    try {
      const parsed: unknown = JSON.parse(json ?? 'null');
      if (!Array.isArray(parsed) || !parsed.every((scope) => typeof scope === 'string'))
        return null;
      return verifiedScopes(parsed.join(' '), catalogueOnly);
    } catch {
      return null;
    }
  }
  const grant = matchingScopes(current?.scopes_json ?? null);
  const rows = await env.DB.prepare(
    `SELECT pending_id,selection_expires_at,choices_json,scopes_json FROM xpm_oauth_states
    WHERE actor_id=? AND actor_email=? AND selection_expires_at>? AND token_expires_at>?
      AND base_revision=(SELECT connection_revision FROM xpm_connection WHERE id=1) ORDER BY created_at DESC LIMIT 10`,
  )
    .bind(actor.id, actor.email, now, now)
    .all<Pick<Pending, 'pending_id' | 'selection_expires_at' | 'choices_json' | 'scopes_json'>>();
  return {
    ...base,
    enabled: true,
    configured,
    resetConsentAvailable: configured && (await consentResetAvailable(env, now)),
    connection: current
      ? {
          connected: Boolean(current.connected),
          reconnectRequired: Boolean(current.reconnect_required || (current.connected && !grant)),
          tenantId: current.tenant_id,
          tenantName: current.tenant_name,
          connectionId: current.connection_id,
          tenantType: current.connected ? 'PRACTICEMANAGER' : null,
          revision: current.connection_revision,
          grantedScopes: grant ?? [],
          throttleUntil: current.throttle_until,
        }
      : null,
    pending: rows.results
      .filter((row) => matchingScopes(row.scopes_json))
      .map((row) => ({
        pendingId: row.pending_id,
        expiresAt: row.selection_expires_at,
        choices: JSON.parse(row.choices_json) as PracticeChoice[],
      })),
  };
}
