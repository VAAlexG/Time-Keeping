import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accessToken,
  beginConnection,
  connection,
  disconnect,
  finishConnection,
  selectPractice,
  status,
} from '../server/xpm/oauth';
import { XPM_SCOPES, XpmProblem, verifiedScopes, type XpmEnv } from '../server/xpm/types';
import { runtimeCallbackOutcome } from '../worker/xpm-routes';
import {
  verifiedScopes as verifiedReadScopes,
  XPM_READ_SCOPES,
  REQUIRED_SCOPES as REQUIRED_READ_SCOPES,
} from '../server/xpm-read/types';
import { decrypt, sha256 } from '../server/xero/crypto';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const ORIGIN = 'https://runtime.example.test';
const CALLBACK = `${ORIGIN}/api/xpm/oauth/callback`;
const TENANT = '10000000-0000-4000-8000-000000000021';
const CONNECTION = '20000000-0000-4000-8000-000000000021';
const actor = {
  id: '30000000-0000-4000-8000-000000000021',
  email: 'runtime-admin@example.test',
  role: 'admin',
};
const key = btoa('01234567890123456789012345678901'); // Synthetic test key only.
const runtime = (overrides: Partial<XpmEnv> = {}): XpmEnv => ({
  DB: env.DB,
  XPM_ENABLED: 'true',
  XPM_CLIENT_ID: 'runtime-client-fixture',
  XPM_CLIENT_SECRET: 'runtime-secret-fixture',
  XPM_REDIRECT_URI: CALLBACK,
  XPM_TOKEN_KEY: key,
  ...overrides,
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
function provider(scope = XPM_SCOPES.join(' '), tenantId = TENANT) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe('manual');
    expect(init?.credentials).toBe('omit');
    if (String(input) === 'https://identity.xero.com/connect/token')
      return json({
        access_token: 'runtime-access-fixture',
        refresh_token: 'runtime-refresh-fixture',
        token_type: 'Bearer',
        expires_in: 1800,
        scope,
      });
    if (String(input) === 'https://api.xero.com/connections')
      return json([
        {
          id: CONNECTION,
          tenantId,
          tenantName: 'Runtime practice',
          tenantType: 'PRACTICEMANAGER',
        },
        {
          id: '20000000-0000-4000-8000-000000000022',
          tenantId: '10000000-0000-4000-8000-000000000022',
          tenantName: 'Other tenant type',
          tenantType: 'PRACTICE',
        },
      ]);
    throw new Error('Unexpected provider request');
  });
}
async function pending(
  fetcher: typeof fetch = provider(),
  config: XpmEnv = runtime(),
  reset = false,
) {
  const start = await beginConnection(config, actor, ORIGIN, NOW, reset);
  const authorization = new URL(start.authorisationUrl);
  const callback = new URL(CALLBACK);
  callback.search = new URLSearchParams({
    state: authorization.searchParams.get('state')!,
    code: 'runtime-code-fixture',
  }).toString();
  const result = await finishConnection(config, actor, callback, fetcher, NOW);
  return { authorization, callback, result };
}

beforeEach(async () => {
  await env.DB.prepare(
    "UPDATE xpm_catalogue_control SET source='legacy',tenant_id=NULL,generation=0,active_run_id=NULL WHERE id=1",
  ).run();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM xpm_oauth_states'),
    env.DB.prepare('DELETE FROM xpm_events'),
    env.DB.prepare('DELETE FROM xpm_connection'),
    env.DB.prepare('INSERT INTO xpm_connection(id) VALUES(1)'),
  ]);
});

async function connect(fetcher: typeof fetch = provider(), tenantId = TENANT) {
  const { result } = await pending(fetcher);
  await selectPractice(
    runtime(),
    actor,
    { pendingId: result.pendingId, tenantId, confirmation: tenantId },
    NOW,
  );
  return (await connection(runtime()))!;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function tokenResponse(scope: string | undefined = XPM_SCOPES.join(' ')) {
  return json({
    access_token: 'rotated-runtime-access',
    refresh_token: 'rotated-runtime-refresh',
    token_type: 'Bearer',
    expires_in: 1800,
    ...(scope === undefined ? {} : { scope }),
  });
}

describe('separate runtime Practice Manager consent', () => {
  it('constructs native Worker requests with the redirect guard', async () => {
    const mock = provider();
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(String(input), init);
      expect(request.redirect).toBe('manual');
      expect(request.headers.has('Cookie')).toBe(false);
      return mock(input, init);
    });
    await pending(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('rejects provider redirects before another OAuth request', async () => {
    for (const statusCode of [301, 302, 303, 307, 308]) {
      for (const location of [undefined, 'https://unexpected.example.test/token']) {
        const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          expect(init?.redirect).toBe('manual');
          return new Response(null, {
            status: statusCode,
            headers: location ? { Location: location } : {},
          });
        });
        await expect(pending(fetcher)).rejects.toMatchObject({ code: 'XERO_HTTP' });
        expect(fetcher).toHaveBeenCalledOnce();
        expect((await connection(runtime()))?.connected).toBe(0);
      }
    }
  });

  it('is disabled by default and does not interpret proof credentials as runtime configuration', async () => {
    const disabled = { DB: env.DB };
    expect(await status(disabled, actor, NOW)).toMatchObject({
      enabled: false,
      configured: false,
      automaticWrites: false,
    });
    await expect(beginConnection(disabled, actor, ORIGIN, NOW)).rejects.toMatchObject({
      code: 'DISABLED',
    });
    await expect(
      beginConnection(runtime({ XPM_CLIENT_SECRET: undefined }), actor, ORIGIN, NOW),
    ).rejects.toMatchObject({ code: 'CONFIGURATION' });
  });

  it('requests the explicit runtime grant while the original proof still rejects it', async () => {
    const { authorization } = await pending();
    expect(authorization.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(authorization.searchParams.get('scope')).toBe(XPM_SCOPES.join(' '));
    expect(() => verifiedReadScopes(XPM_SCOPES.join(' '))).toThrow();
    expect(() =>
      verifiedScopes('offline_access practicemanager.client.read practicemanager.job.read'),
    ).toThrow();
    expect(() => verifiedScopes(`${XPM_SCOPES.join(' ')} practicemanager.read`)).toThrow();
    expect(() => verifiedScopes(`${XPM_SCOPES.join(' ')} accounting.contacts.read`)).toThrow();
  });

  it('requires explicit practice confirmation and stores encrypted runtime tokens independently', async () => {
    const proofBefore = await env.DB.prepare(
      'SELECT * FROM xpm_read_connection WHERE id=1',
    ).first();
    const { result } = await pending();
    expect(result.choices).toHaveLength(1);
    expect((await connection(runtime()))?.connected).toBe(0);
    await expect(
      selectPractice(
        runtime(),
        actor,
        { pendingId: result.pendingId, tenantId: TENANT, confirmation: CONNECTION },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CONFIRM_PRACTICE' });
    await selectPractice(
      runtime(),
      actor,
      { pendingId: result.pendingId, tenantId: TENANT, confirmation: TENANT },
      NOW,
    );
    const selected = await connection(runtime());
    expect(selected).toMatchObject({ connected: 1, tenant_id: TENANT, connection_id: CONNECTION });
    expect(selected?.encrypted_tokens).not.toContain('runtime-access-fixture');
    await expect(
      decrypt(selected!.encrypted_tokens!, key, `timekeeper:xpm-read:tenant:${TENANT}:v1`),
    ).rejects.toThrow();
    expect(await env.DB.prepare('SELECT * FROM xpm_read_connection WHERE id=1').first()).toEqual(
      proofBefore,
    );
    expect(await accessToken(runtime(), provider(), NOW)).toMatchObject({
      tenantId: TENANT,
      connectionId: CONNECTION,
      scopes: expect.arrayContaining(['practicemanager.staff.read', 'practicemanager.time']),
    });
    expect(JSON.stringify(await status(runtime(), actor, NOW))).not.toMatch(
      /runtime-access-fixture|runtime-refresh-fixture|encrypted_tokens/,
    );
  });

  it('rejects used state and a narrowed or widened runtime grant', async () => {
    const { callback } = await pending();
    const retry = provider();
    await expect(finishConnection(runtime(), actor, callback, retry, NOW)).rejects.toMatchObject({
      code: 'OAUTH_STATE',
    });
    expect(retry).not.toHaveBeenCalled();
    await expect(
      pending(provider('offline_access practicemanager.client.read practicemanager.job.read')),
    ).rejects.toMatchObject({ code: 'SCOPE' });
    await expect(pending(provider(`${XPM_SCOPES.join(' ')} projects`))).rejects.toMatchObject({
      code: 'SCOPE',
    });
  });

  it('reports only fixed scope categories while rejecting an incorrect grant', async () => {
    const cases = [
      [`${XPM_SCOPES.join(' ')} projects`, 'scope-response-extra-projects-claim-absent'],
      [
        XPM_SCOPES.filter((scope) => scope !== 'offline_access').join(' '),
        'scope-response-missing-offline-claim-absent',
      ],
      [`${XPM_SCOPES.join(' ')} private-sentinel`, 'scope-response-extra-other-claim-absent'],
    ];
    for (const [scope, outcome] of cases) {
      const fetcher = provider(scope);
      await expect(pending(fetcher)).rejects.toMatchObject({ code: 'SCOPE', outcome });
      expect(fetcher).toHaveBeenCalledOnce();
      expect((await connection(runtime()))?.connected).toBe(0);
    }
  });

  it('distinguishes inconsistent token metadata without accepting it', async () => {
    const header = btoa(JSON.stringify({ alg: 'HS256' }));
    const claims = btoa(JSON.stringify({ scope: XPM_SCOPES.filter((scope) => scope !== 'email') }));
    const fetcher = vi.fn(async () =>
      json({
        access_token: `${header}.${claims.replace(/=+$/, '')}.fixture`,
        refresh_token: 'synthetic-refresh',
        token_type: 'Bearer',
        expires_in: 1800,
        scope: XPM_SCOPES.join(' '),
      }),
    );
    await expect(pending(fetcher)).rejects.toMatchObject({
      code: 'SCOPE',
      outcome: 'scope-identity-mismatch',
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect((await connection(runtime()))?.connected).toBe(0);
  });

  it('requires explicit recovery enablement and intent before revoking a wider grant', async () => {
    const config = runtime({
      XPM_CONSENT_RESET_ENABLED: 'true',
      XPM_CATALOGUE_ENABLED: 'false',
      XPM_TIME_ENABLED: 'false',
      XPM_READ_ENABLED: 'false',
      XERO_ENABLED: 'false',
    });
    const scope = `${XPM_SCOPES.join(' ')} accounting.contacts.read`;
    const header = btoa(JSON.stringify({ alg: 'HS256' })).replace(/=+$/, '');
    const claims = btoa(JSON.stringify({ scope })).replace(/=+$/, '');
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://identity.xero.com/connect/token')
        return json({
          access_token: `${header}.${claims}.fixture`,
          refresh_token: 'synthetic-reset-refresh',
          token_type: 'Bearer',
          expires_in: 1800,
          scope,
        });
      expect(String(input)).toBe('https://identity.xero.com/connect/revocation');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('manual');
      expect(init?.body).toBe('token=synthetic-reset-refresh');
      return new Response(null, { status: 200 });
    });
    const disabled = runtime();
    const rejected = pending(fetcher, disabled, true);
    await expect(rejected).rejects.toMatchObject({ code: 'RESET_DISABLED' });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(pending(fetcher, config)).rejects.toMatchObject({ code: 'SCOPE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockClear();
    await expect(pending(fetcher, config, true)).rejects.toMatchObject({ code: 'RESET_COMPLETE' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await connection(config))?.connected).toBe(0);
    expect((await connection(config))?.encrypted_tokens).toBeNull();
    const pendingSql = 'SELECT COUNT(*) AS n FROM xpm_oauth_states WHERE pending_id IS NOT NULL';
    const eventSql = "SELECT COUNT(*) AS n FROM xpm_events WHERE action='oauth_reset_confirmed'";
    expect(await env.DB.prepare(pendingSql).first()).toEqual({ n: 0 });
    expect(await env.DB.prepare(eventSql).first()).toEqual({ n: 1 });
  });

  it('classifies token rejection without exposing provider content', async () => {
    const cases = [
      ['invalid_client', 'TOKEN_INVALID_CLIENT', 'token-invalid-client'],
      ['invalid_grant', 'TOKEN_INVALID_GRANT', 'token-invalid-grant'],
      ['unauthorized_client', 'TOKEN_UNAUTHORIZED_CLIENT', 'token-unauthorized-client'],
      ['unsupported_grant_type', 'TOKEN_GRANT_TYPE', 'token-grant-type'],
      ['unknown', 'RECONNECT', 'token-rejected'],
    ];
    for (const [rejection, code, outcome] of cases) {
      const body = JSON.stringify({ error: rejection, error_description: 'private' });
      const fetcher = vi.fn(async () => {
        return new Response(body, { status: 400, headers: { 'Content-Type': 'application/json' } });
      });
      await expect(pending(fetcher)).rejects.toMatchObject({ code });
      expect(fetcher).toHaveBeenCalledOnce();
      expect((await connection(runtime()))?.connected).toBe(0);
      expect(runtimeCallbackOutcome(new XpmProblem(code, 'private'))).toBe(outcome);
    }
  });

  it('maps callback failures to fixed categories only', () => {
    expect(runtimeCallbackOutcome(new XpmProblem('CONNECTIONS', 'private'))).toBe(
      'connections-response',
    );
    expect(runtimeCallbackOutcome(new XpmProblem('NETWORK', 'private'))).toBe('provider-network');
    expect(runtimeCallbackOutcome(new XpmProblem('SCOPE', 'private'))).toBe('scope');
    expect(runtimeCallbackOutcome(new XpmProblem('constructor', 'private'))).toBe('internal');
    expect(runtimeCallbackOutcome(new XpmProblem('unknown', 'private'))).toBe('internal');
    expect(runtimeCallbackOutcome(new Error('private'))).toBe('internal');
  });

  it('clears only runtime credentials on disconnect and invalidates pending authorisations', async () => {
    const { result } = await pending();
    await selectPractice(
      runtime(),
      actor,
      { pendingId: result.pendingId, tenantId: TENANT, confirmation: TENANT },
      NOW,
    );
    const before = (await connection(runtime()))!.connection_revision;
    const another = await pending();
    expect(await disconnect(runtime(), actor, NOW)).toEqual({
      disconnected: true,
      remoteConsentRevoked: false,
    });
    expect(await connection(runtime())).toMatchObject({
      connected: 0,
      encrypted_tokens: null,
      connection_revision: before + 1,
    });
    await expect(
      selectPractice(
        runtime(),
        actor,
        { pendingId: another.result.pendingId, tenantId: TENANT, confirmation: TENANT },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PENDING_SELECTION' });
  });

  it('binds hashed one-use runtime state to the exact actor, callback and expiry', async () => {
    const start = new URL((await beginConnection(runtime(), actor, ORIGIN, NOW)).authorisationUrl);
    const state = start.searchParams.get('state')!;
    expect(await env.DB.prepare('SELECT state_hash FROM xpm_oauth_states').first()).toEqual({
      state_hash: await sha256(state),
    });
    const callback = new URL(`${CALLBACK}?state=${state}&code=synthetic-code`),
      fetcher = provider();
    for (const changed of [
      { ...actor, id: crypto.randomUUID() },
      { ...actor, email: 'other-admin@example.test' },
    ])
      await expect(
        finishConnection(runtime(), changed, callback, fetcher, NOW),
      ).rejects.toMatchObject({ code: 'OAUTH_STATE' });
    await expect(
      finishConnection(
        runtime(),
        actor,
        new URL(`https://other.example.test${callback.pathname}${callback.search}`),
        fetcher,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'OAUTH_STATE' });
    await expect(
      finishConnection(runtime(), actor, callback, fetcher, NOW + 600000),
    ).rejects.toMatchObject({ code: 'OAUTH_STATE' });
    expect(fetcher).not.toHaveBeenCalled();
    await finishConnection(runtime(), actor, callback, fetcher, NOW);
    await expect(finishConnection(runtime(), actor, callback, fetcher, NOW)).rejects.toMatchObject({
      code: 'OAUTH_STATE',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('allows exactly one simultaneous practice confirmation and rejects a replaced pending choice', async () => {
    const first = await pending(),
      second = await pending();
    await env.DB.prepare('DELETE FROM xpm_transaction_guard').run();
    const selections = await Promise.allSettled(
      [first, second].map(({ result }) =>
        selectPractice(
          runtime(),
          actor,
          { pendingId: result.pendingId, tenantId: TENANT, confirmation: TENANT },
          NOW,
        ),
      ),
    );
    expect(selections.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await connection(runtime()))?.connection_revision).toBe(1);
    await expect(
      selectPractice(
        runtime(),
        actor,
        { pendingId: first.result.pendingId, tenantId: TENANT, confirmation: TENANT },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PENDING_SELECTION' });
    expect(await env.DB.prepare('SELECT asserted FROM xpm_transaction_guard').first()).toEqual({
      asserted: 1,
    });
  });

  it('pins runtime practice selection to the active catalogue tenant', async () => {
    const other = '10000000-0000-4000-8000-000000000029';
    const { result } = await pending(provider(XPM_SCOPES.join(' '), other));
    await env.DB.prepare("UPDATE xpm_catalogue_control SET source='xpm',tenant_id=? WHERE id=1")
      .bind(TENANT)
      .run();
    await expect(
      selectPractice(
        runtime(),
        actor,
        { pendingId: result.pendingId, tenantId: other, confirmation: other },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CATALOGUE_PRACTICE' });
    expect((await connection(runtime()))?.connected).toBe(0);
    await connect();
    expect((await connection(runtime()))?.tenant_id).toBe(TENANT);
  });
});

describe('catalogue-only runtime consent', () => {
  const readOnly = runtime({
    XPM_CATALOGUE_ONLY: 'true',
    XPM_TIME_ENABLED: 'false',
    XPM_CATALOGUE_ENABLED: 'true',
  });
  const readGrant = XPM_READ_SCOPES.join(' ');
  const minimal = REQUIRED_READ_SCOPES.join(' ');
  const select = (pendingId: string) => ({ pendingId, tenantId: TENANT, confirmation: TENANT });
  async function connectRead() {
    const { authorization, result } = await pending(provider(readGrant), readOnly);
    expect(authorization.searchParams.get('scope')).toBe(readGrant);
    expect(authorization.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect((await status(readOnly, actor, NOW)).pending).toHaveLength(1);
    await expect(
      selectPractice(readOnly, actor, select(result.pendingId), NOW),
    ).resolves.toMatchObject({ readOnly: true });
  }
  it('binds the selected practice to a client and job read grant, separately from the proof and full grant', async () => {
    const proof = 'SELECT * FROM xpm_read_connection WHERE id=1';
    const original = await env.DB.prepare(proof).first();
    await connectRead();
    const summary = await status(readOnly, actor, NOW);
    expect(summary).toMatchObject({
      purpose: 'catalogue-only',
      allowedScopes: XPM_READ_SCOPES,
      resetConsentAvailable: false,
      readOnly: true,
      connection: { connected: true, reconnectRequired: false },
    });
    expect(await accessToken(readOnly, provider(), NOW)).toMatchObject({
      catalogueOnly: true,
      scopes: [...XPM_READ_SCOPES].sort(),
    });
    expect(await env.DB.prepare(proof).first()).toEqual(original);
    expect((await status(runtime(), actor, NOW)).connection?.reconnectRequired).toBe(true);
    await expect(accessToken(runtime(), provider(), NOW)).rejects.toMatchObject({ code: 'SCOPE' });
    const rotated = await accessToken(readOnly, provider(minimal), NOW + 1800000);
    expect(rotated.scopes).toEqual([...REQUIRED_READ_SCOPES].sort());
    expect(rotated.catalogueOnly).toBe(true);
  });
  it('accepts only the exact read permissions plus optional identity claims', async () => {
    expect(verifiedScopes(minimal, true)).toEqual([...REQUIRED_READ_SCOPES].sort());
    for (const grant of [
      ...REQUIRED_READ_SCOPES.map((scope) => readGrant.replace(scope, '')),
      XPM_SCOPES.join(' '),
      ...[
        'accounting.contacts.read',
        'practicemanager.staff.read',
        'practicemanager.time',
        'practicemanager.time.read',
        'practicemanager.read',
        'projects',
      ].map((s) => readGrant + ' ' + s),
    ]) {
      const fetcher = provider(grant);
      await expect(pending(fetcher, readOnly)).rejects.toMatchObject({ code: 'SCOPE' });
      expect(fetcher).toHaveBeenCalledOnce();
    }
    expect((await status(readOnly, actor, NOW)).pending).toEqual([]);
  });
  it('rejects invalid settings, consent resets and switches between grant types during login', async () => {
    for (const bad of [
      { XPM_TIME_ENABLED: 'true' },
      { XPM_TIME_ENABLED: undefined },
      { XPM_CATALOGUE_ONLY: 'yes' },
    ]) {
      await expect(
        beginConnection({ ...readOnly, ...bad }, actor, ORIGIN, NOW),
      ).rejects.toMatchObject({ code: 'CONFIGURATION' });
    }
    await expect(
      beginConnection({ ...readOnly, XPM_CONSENT_RESET_ENABLED: 'true' }, actor, ORIGIN, NOW, true),
    ).rejects.toMatchObject({ code: 'RESET_DISABLED' });
    const authorization = new URL(
      (await beginConnection(readOnly, actor, ORIGIN, NOW)).authorisationUrl,
    );
    const prior = new URL(CALLBACK);
    prior.searchParams.set('state', authorization.searchParams.get('state')!);
    prior.searchParams.set('code', 'stub');
    const unexpected = vi.fn<typeof fetch>();
    await expect(finishConnection(runtime(), actor, prior, unexpected, NOW)).rejects.toMatchObject({
      code: 'OAUTH_STATE',
    });
    expect(unexpected).not.toHaveBeenCalled();
    const result = await finishConnection(readOnly, actor, prior, provider(readGrant), NOW);
    expect((await status(runtime(), actor, NOW)).pending).toHaveLength(0);
    await expect(
      selectPractice(runtime(), actor, select(result.pendingId), NOW),
    ).rejects.toMatchObject({ code: 'SCOPE' });
    await connect();
    await expect(accessToken(readOnly, unexpected, NOW)).rejects.toMatchObject({ code: 'SCOPE' });
    expect(unexpected).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    readGrant + ' practicemanager.time',
    readGrant.replace('offline_access', ''),
    readGrant.replace('practicemanager.client.read', ''),
  ])(
    'rejects an unsafe or unverifiable rotation without overwriting the last credentials',
    async (scope) => {
      await connectRead();
      const stored = await connection(readOnly);
      const fetcher = vi.fn(async () =>
        json({
          access_token: 'opaque-new',
          refresh_token: 'new-refresh',
          token_type: 'Bearer',
          expires_in: 1800,
          scope,
        }),
      );
      await expect(accessToken(readOnly, fetcher, NOW + 1800000)).rejects.toMatchObject({
        code: 'SCOPE',
      });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(await connection(readOnly)).toMatchObject({
        encrypted_tokens: stored?.encrypted_tokens,
        reconnect_required: 1,
        refresh_lease_token: null,
      });
    },
  );
});

describe('runtime token rotation and persisted backoff', () => {
  it('permits one refresh and preserves the verified grant if refresh omits scope', async () => {
    await connect();
    await env.DB.prepare('UPDATE xpm_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const fetcher = vi.fn(async () => {
      entered.resolve();
      return release.promise;
    });
    const first = accessToken(runtime(), fetcher, NOW);
    await entered.promise;
    await expect(accessToken(runtime(), fetcher, NOW)).rejects.toMatchObject({
      code: 'REFRESH_BUSY',
    });
    release.resolve(
      json({
        access_token: 'rotated-runtime-access',
        refresh_token: 'rotated-runtime-refresh',
        token_type: 'Bearer',
        expires_in: 1800,
      }),
    );
    expect(await first).toMatchObject({
      token: 'rotated-runtime-access',
      tokenRevision: 2,
      scopeEvidence: 'unchanged_refresh_grant',
      scopes: expect.arrayContaining(['practicemanager.staff.read', 'practicemanager.time']),
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect((await connection(runtime()))?.refresh_lease_token).toBeNull();
  });

  it('does not restore credentials if a disconnect races a successful refresh', async () => {
    await connect();
    await env.DB.prepare('UPDATE xpm_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const refreshing = accessToken(
      runtime(),
      vi.fn(async () => {
        entered.resolve();
        return release.promise;
      }),
      NOW,
    );
    const rejected = expect(refreshing).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    await entered.promise;
    await disconnect(runtime(), actor, NOW);
    release.resolve(tokenResponse());
    await rejected;
    expect(await connection(runtime())).toMatchObject({
      connected: 0,
      encrypted_tokens: null,
      refresh_lease_token: null,
    });
  });

  it('persists Retry-After against response time and makes no retry during the pause', async () => {
    const original = await connect();
    await env.DB.prepare('UPDATE xpm_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    let clock = NOW;
    const fetcher = vi.fn(async () => {
      clock += 12000;
      return new Response('{}', { status: 429, headers: { 'Retry-After': '120' } });
    });
    await expect(accessToken(runtime(), fetcher, () => clock)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 120,
    });
    expect(await connection(runtime())).toMatchObject({
      throttle_until: NOW + 132000,
      encrypted_tokens: original.encrypted_tokens,
      reconnect_required: 0,
      refresh_lease_token: null,
    });
    await expect(accessToken(runtime(), fetcher, NOW + 131000)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 1,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    const retry = provider();
    expect(await accessToken(runtime(), retry, NOW + 132000)).toMatchObject({
      tokenRevision: original.token_revision + 1,
    });
    expect(retry).toHaveBeenCalledOnce();
  });

  it('keeps a longer concurrent runtime pause when the token endpoint asks for less time', async () => {
    await connect();
    await env.DB.prepare('UPDATE xpm_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const fetcher = vi.fn(async () => {
      await env.DB.prepare('UPDATE xpm_connection SET throttle_until=? WHERE id=1')
        .bind(NOW + 300000)
        .run();
      return new Response('{}', { status: 429, headers: { 'Retry-After': '30' } });
    });
    await expect(accessToken(runtime(), fetcher, NOW)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });
    expect((await connection(runtime()))?.throttle_until).toBe(NOW + 300000);
  });

  it('does not apply a delayed 429 or credentials to a reconnected practice revision', async () => {
    await connect();
    await env.DB.prepare('UPDATE xpm_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const refreshing = accessToken(
      runtime(),
      vi.fn(async () => {
        entered.resolve();
        return release.promise;
      }),
      NOW,
    );
    const rejected = expect(refreshing).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    await entered.promise;
    await disconnect(runtime(), actor, NOW);
    const replacement = await connect();
    release.resolve(new Response('{}', { status: 429, headers: { 'Retry-After': '600' } }));
    await rejected;
    expect(await connection(runtime())).toMatchObject({
      connected: 1,
      connection_revision: replacement.connection_revision,
      encrypted_tokens: replacement.encrypted_tokens,
      throttle_until: 0,
      refresh_lease_token: null,
    });
  });

  it('invalidates a runtime refresh that widens its grant', async () => {
    await connect();
    await env.DB.prepare('UPDATE xpm_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    await expect(
      accessToken(
        runtime(),
        vi.fn(async () => tokenResponse(`${XPM_SCOPES.join(' ')} accounting.contacts`)),
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'SCOPE' });
    expect((await connection(runtime()))?.reconnect_required).toBe(1);
  });
});
