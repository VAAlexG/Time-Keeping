import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../worker';
import type { Env } from '../worker/env';
import {
  accessToken,
  beginConnection,
  connection,
  disconnect,
  finishConnection,
  selectPractice,
  status,
} from '../server/xpm-read/oauth';
import { runReadProof } from '../server/xpm-read/proof';
import { XPM_READ_SCOPES, type XpmActor, type XpmReadEnv } from '../server/xpm-read/types';
import { sha256 } from '../server/xero/crypto';

const NOW = Date.parse('2026-12-09T00:00:00Z');
const ORIGIN = 'https://timekeeper.example.test';
const CALLBACK = `${ORIGIN}/api/xpm-read/oauth/callback`;
const TOKEN = 'https://identity.xero.com/connect/token';
const CONNECTIONS = 'https://api.xero.com/connections';
const CLIENTS = 'https://api.xero.com/practicemanager/3.1/client.api/paged-list?fields=';
const JOBS = 'https://api.xero.com/practicemanager/3.1/job.api/current?fields=';
const PRACTICE = '10000000-0000-4000-8000-000000000001';
const SECOND_PRACTICE = '10000000-0000-4000-8000-000000000002';
const ACCOUNTING = '10000000-0000-4000-8000-000000000003';
const PRACTICE_CONNECTION = '20000000-0000-4000-8000-000000000001';
const SECOND_CONNECTION = '20000000-0000-4000-8000-000000000002';
const admin: XpmActor = {
  id: '30000000-0000-4000-8000-000000000001',
  email: 'admin@example.test',
  role: 'admin',
};
const otherAdmin: XpmActor = {
  id: '30000000-0000-4000-8000-000000000002',
  email: 'other-admin@example.test',
  role: 'admin',
};
const employee: XpmActor = {
  id: '30000000-0000-4000-8000-000000000003',
  email: 'staff@example.test',
  role: 'employee',
};
const key = btoa('01234567890123456789012345678901'); // Synthetic test key only.

function bindings(overrides: Partial<XpmReadEnv> = {}): XpmReadEnv {
  return {
    DB: env.DB,
    XPM_READ_ENABLED: 'true',
    XPM_READ_CLIENT_ID: 'read-proof-fixture',
    XPM_READ_CLIENT_SECRET: 'fixture-secret',
    XPM_READ_REDIRECT_URI: CALLBACK,
    XPM_READ_TOKEN_KEY: key,
    ...overrides,
  };
}
function json(value: unknown, statusCode = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status: statusCode,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
function token(overrides: Record<string, unknown> = {}) {
  return {
    access_token: 'fixture-access-token',
    refresh_token: 'fixture-refresh-token',
    token_type: 'Bearer',
    expires_in: 1800,
    scope: XPM_READ_SCOPES.join(' '),
    ...overrides,
  };
}
function jwtWithScopes(scopes: unknown) {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${encode({ alg: 'RS256' })}.${encode({ scope: scopes })}.fixture-signature`;
}
function choices() {
  return [
    {
      id: '20000000-0000-4000-8000-000000000003',
      tenantId: ACCOUNTING,
      tenantType: 'ORGANISATION',
      tenantName: 'Accounting fixture',
    },
    {
      id: PRACTICE_CONNECTION,
      tenantId: PRACTICE,
      tenantType: 'PRACTICEMANAGER',
      tenantName: null,
    },
    {
      id: SECOND_CONNECTION,
      tenantId: SECOND_PRACTICE,
      tenantType: 'PRACTICEMANAGER',
      tenantName: 'Second practice fixture',
    },
    {
      id: '20000000-0000-4000-8000-000000000004',
      tenantId: '10000000-0000-4000-8000-000000000004',
      tenantType: 'PRACTICE',
      tenantName: 'HQ fixture',
    },
  ];
}
function provider(overrides: Partial<Record<string, () => Response | Promise<Response>>> = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    expect(init?.redirect).toBe('manual');
    expect(init?.credentials).toBe('omit');
    if (overrides[url]) return overrides[url]!();
    if (url === TOKEN) return json(token());
    if (url === CONNECTIONS) return json(choices());
    if (url === CLIENTS)
      return json({
        status: 'OK',
        clients: [{}, {}],
        pagination: { links: { next: 'https://unexpected.example.test/steal-token' } },
      });
    if (url === JOBS) return json({ status: 'OK', jobs: [{}] });
    throw new Error(`Unexpected provider request: ${url}`);
  });
}
async function pending(
  testEnv = bindings(),
  fetcher: typeof fetch = provider(),
  actor = admin,
  now = NOW,
) {
  const start = await beginConnection(testEnv, actor, ORIGIN, now);
  const authorisation = new URL(start.authorisationUrl);
  const callback = new URL(CALLBACK);
  callback.search = new URLSearchParams({
    state: authorisation.searchParams.get('state')!,
    code: 'fixture-code',
  }).toString();
  return {
    ...(await finishConnection(testEnv, actor, callback, fetcher, now)),
    callback,
    authorisation,
  };
}
async function connect(
  testEnv = bindings(),
  fetcher: typeof fetch = provider(),
  tenantId = PRACTICE,
  now = NOW,
) {
  const selection = await pending(testEnv, fetcher, admin, now);
  await selectPractice(
    testEnv,
    admin,
    { pendingId: selection.pendingId, tenantId, confirmation: tenantId },
    now,
  );
  return (await connection(testEnv))!;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM xpm_read_oauth_states'),
    env.DB.prepare('DELETE FROM xpm_read_events'),
    env.DB.prepare('DELETE FROM xpm_read_proofs'),
    env.DB.prepare('DELETE FROM xpm_read_connection'),
    env.DB.prepare('INSERT INTO xpm_read_connection(id) VALUES(1)'),
  ]);
});
afterEach(() => vi.unstubAllGlobals());

describe('isolated XPM read authorisation', () => {
  it('is default off and requires an administrator before touching a remote service', async () => {
    for (const flag of [undefined, 'false', 'TRUE', '1']) {
      await expect(
        beginConnection(bindings({ XPM_READ_ENABLED: flag }), admin, ORIGIN, NOW),
      ).rejects.toMatchObject({ code: 'DISABLED' });
      expect(await status(bindings({ XPM_READ_ENABLED: flag }), admin, NOW)).toMatchObject({
        enabled: false,
        connection: null,
      });
    }
    await expect(beginConnection(bindings(), employee, ORIGIN, NOW)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(status(bindings(), employee, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(disconnect(bindings(), employee, NOW)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_read_oauth_states').first<{
        n: number;
      }>())!.n,
    ).toBe(0);
  });

  it('requires the separate credentials, valid encryption key and exact same-origin callback', async () => {
    for (const override of [
      { XPM_READ_CLIENT_SECRET: undefined },
      { XPM_READ_TOKEN_KEY: 'invalid' },
      { XPM_READ_REDIRECT_URI: 'http://timekeeper.example.test/api/xpm-read/oauth/callback' },
      { XPM_READ_REDIRECT_URI: `${CALLBACK}?redirect=elsewhere` },
      { XPM_READ_REDIRECT_URI: `${ORIGIN}/api/projects/oauth/callback` },
    ])
      await expect(beginConnection(bindings(override), admin, ORIGIN, NOW)).rejects.toMatchObject({
        code: 'CONFIGURATION',
      });
    await expect(
      beginConnection(bindings(), admin, 'https://other.example.test', NOW),
    ).rejects.toMatchObject({ code: 'CONFIGURATION' });
  });

  it('binds hashed one-use state to the administrator, callback and expiry', async () => {
    const testEnv = bindings(),
      fetcher = provider();
    const start = new URL((await beginConnection(testEnv, admin, ORIGIN, NOW)).authorisationUrl);
    const state = start.searchParams.get('state')!;
    const stored = await env.DB.prepare('SELECT state_hash FROM xpm_read_oauth_states').first<{
      state_hash: string;
    }>();
    expect(stored?.state_hash).toBe(await sha256(state));
    expect(stored?.state_hash).not.toBe(state);
    expect(start.searchParams.get('scope')).toBe(XPM_READ_SCOPES.join(' '));
    expect(start.searchParams.get('scope')).not.toContain('accounting');
    const callback = new URL(`${CALLBACK}?state=${state}&code=fixture`);
    for (const actor of [otherAdmin, { ...admin, email: 'changed@example.test' }])
      await expect(finishConnection(testEnv, actor, callback, fetcher, NOW)).rejects.toMatchObject({
        code: 'OAUTH_STATE',
      });
    await expect(
      finishConnection(
        testEnv,
        admin,
        new URL(`https://other.example.test${callback.pathname}${callback.search}`),
        fetcher,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'OAUTH_STATE' });
    expect(fetcher).not.toHaveBeenCalled();
    await finishConnection(testEnv, admin, callback, fetcher, NOW);
    await expect(finishConnection(testEnv, admin, callback, fetcher, NOW)).rejects.toMatchObject({
      code: 'OAUTH_STATE',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const expired = new URL((await beginConnection(testEnv, admin, ORIGIN, NOW)).authorisationUrl);
    await expect(
      finishConnection(
        testEnv,
        admin,
        new URL(`${CALLBACK}?state=${expired.searchParams.get('state')}&code=fixture`),
        fetcher,
        NOW + 600_000,
      ),
    ).rejects.toMatchObject({ code: 'OAUTH_STATE' });
  });

  it('filters mixed connections, requires explicit UUID confirmation and never selects the first tenant', async () => {
    const testEnv = bindings();
    const selection = await pending(testEnv);
    expect(selection.choices.map((item) => item.tenantId)).toEqual([PRACTICE, SECOND_PRACTICE]);
    expect(selection.choices[0].tenantName).toBeNull();
    expect((await connection(testEnv))?.connected).toBe(0);
    expect((await status(testEnv, otherAdmin, NOW)).pending).toEqual([]);
    await expect(
      selectPractice(
        testEnv,
        admin,
        { pendingId: selection.pendingId, tenantId: ACCOUNTING, confirmation: ACCOUNTING },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PRACTICE' });
    await expect(
      selectPractice(
        testEnv,
        admin,
        {
          pendingId: selection.pendingId,
          tenantId: SECOND_PRACTICE,
          confirmation: 'Second practice fixture',
        },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CONFIRM_PRACTICE' });
    await expect(
      selectPractice(
        testEnv,
        otherAdmin,
        {
          pendingId: selection.pendingId,
          tenantId: SECOND_PRACTICE,
          confirmation: SECOND_PRACTICE,
        },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PENDING_SELECTION' });
    await selectPractice(
      testEnv,
      admin,
      { pendingId: selection.pendingId, tenantId: SECOND_PRACTICE, confirmation: SECOND_PRACTICE },
      NOW,
    );
    const selected = await connection(testEnv);
    expect(selected).toMatchObject({
      tenant_id: SECOND_PRACTICE,
      connection_id: SECOND_CONNECTION,
      connected: 1,
    });
    expect(selected?.encrypted_tokens).not.toContain('fixture-access-token');
    expect(selected?.encrypted_tokens).not.toContain('fixture-refresh-token');
    expect(JSON.stringify(await status(testEnv, admin, NOW))).not.toMatch(
      /encrypted_tokens|fixture-access-token|fixture-refresh-token/,
    );
  });

  it.each([
    [
      'Accounting only',
      choices().filter((item) => item.tenantType === 'ORGANISATION'),
      'NO_PRACTICE',
    ],
    ['HQ only', choices().filter((item) => item.tenantType === 'PRACTICE'), 'NO_PRACTICE'],
    ['malformed connection', [{ ...choices()[1], tenantId: '../other' }], 'IDENTIFIER'],
    ['duplicate practice', [choices()[1], choices()[1]], 'CONNECTIONS'],
  ])('rejects %s without activating a connection', async (_label, raw, code) => {
    const fetcher = provider({ [CONNECTIONS]: () => json(raw) });
    await expect(pending(bindings(), fetcher)).rejects.toMatchObject({ code });
    expect((await connection(bindings()))?.connected).toBe(0);
  });

  it.each([
    ['missing read scope', token({ scope: 'offline_access practicemanager.client.read' })],
    ['earlier broad scope', token({ scope: `${XPM_READ_SCOPES.join(' ')} practicemanager.read` })],
    [
      'mixed scope classes',
      token({ scope: `${XPM_READ_SCOPES.join(' ')} accounting.settings.read` }),
    ],
    ['unverified initial scope', token({ scope: undefined })],
  ])('blocks %s without revoking or changing existing connections', async (_label, response) => {
    const fetcher = provider({ [TOKEN]: () => json(response) });
    await expect(pending(bindings(), fetcher)).rejects.toMatchObject({ code: 'SCOPE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await connection(bindings()))?.connected).toBe(0);
  });

  it('uses the documented access-token scope claim when outer scope is omitted', async () => {
    const fetcher = provider({
      [TOKEN]: () =>
        json(token({ access_token: jwtWithScopes([...XPM_READ_SCOPES]), scope: undefined })),
    });
    await connect(bindings(), fetcher);
    expect(await accessToken(bindings(), fetcher, NOW)).toMatchObject({
      tenantId: PRACTICE,
      scopeEvidence: 'access_token_claim',
      scopes: expect.arrayContaining(['practicemanager.client.read', 'practicemanager.job.read']),
    });
    const inconsistent = provider({
      [TOKEN]: () =>
        json(
          token({
            access_token: jwtWithScopes([
              'offline_access',
              'practicemanager.client.read',
              'practicemanager.job.read',
            ]),
          }),
        ),
    });
    await expect(pending(bindings(), inconsistent)).rejects.toMatchObject({ code: 'SCOPE' });
  });

  it('does not replace the selected connection until selection and fences old authorisations after disconnect', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    const initial = await connection(testEnv);
    const next = await pending(testEnv);
    expect(await connection(testEnv)).toEqual(initial);
    await disconnect(testEnv, admin, NOW);
    await expect(
      selectPractice(
        testEnv,
        admin,
        { pendingId: next.pendingId, tenantId: SECOND_PRACTICE, confirmation: SECOND_PRACTICE },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PENDING_SELECTION' });
    await expect(
      finishConnection(testEnv, admin, next.callback, provider(), NOW),
    ).rejects.toMatchObject({ code: 'OAUTH_STATE' });
    expect((await connection(testEnv))?.encrypted_tokens).toBeNull();
  });

  it('authenticates token storage against the selected practice context', async () => {
    await connect();
    await env.DB.prepare('UPDATE xpm_read_connection SET tenant_id=? WHERE id=1')
      .bind(SECOND_PRACTICE)
      .run();
    await expect(accessToken(bindings(), provider(), NOW)).rejects.toMatchObject({
      code: 'TOKEN_STORAGE',
    });
  });
});

describe('rotating XPM credentials', () => {
  it('persists a token-endpoint pause and makes no refresh attempt until it expires', async () => {
    const testEnv = bindings();
    const original = await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    let time = NOW;
    const fetcher = provider({
      [TOKEN]: () => {
        time += 12_000;
        return json({}, 429, { 'Retry-After': '120' });
      },
    });
    await expect(accessToken(testEnv, fetcher, () => time)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 120,
    });
    expect(await connection(testEnv)).toMatchObject({
      throttle_until: NOW + 132_000,
      encrypted_tokens: original.encrypted_tokens,
      reconnect_required: 0,
      refresh_lease_token: null,
      refresh_lease_until: 0,
    });
    await expect(accessToken(testEnv, fetcher, NOW + 131_000)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 1,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const retry = provider();
    expect(await accessToken(testEnv, retry, NOW + 132_000)).toMatchObject({
      connectionRevision: original.connection_revision,
      tokenRevision: original.token_revision + 1,
    });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('interprets a token Retry-After date against the response time', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    let time = NOW;
    const fetcher = provider({
      [TOKEN]: () => {
        time += 12_000;
        return json({}, 429, { 'Retry-After': new Date(NOW + 30_000).toUTCString() });
      },
    });
    await expect(accessToken(testEnv, fetcher, () => time)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 18,
    });
    expect((await connection(testEnv))?.throttle_until).toBe(NOW + 30_000);
  });

  it('keeps a longer concurrent pause when a token response asks for a shorter pause', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const fetcher = provider({
      [TOKEN]: async () => {
        await env.DB.prepare('UPDATE xpm_read_connection SET throttle_until=? WHERE id=1')
          .bind(NOW + 300_000)
          .run();
        return json({}, 429, { 'Retry-After': '30' });
      },
    });
    await expect(accessToken(testEnv, fetcher, NOW)).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    expect((await connection(testEnv))?.throttle_until).toBe(NOW + 300_000);
  });

  it('does not carry a delayed refresh pause into a newly selected practice', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const refresh = accessToken(
      testEnv,
      vi.fn(async () => {
        entered.resolve();
        return release.promise;
      }),
      NOW,
    );
    const rejected = expect(refresh).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    await entered.promise;
    await disconnect(testEnv, admin, NOW);
    await connect(testEnv, provider(), SECOND_PRACTICE, NOW);
    release.resolve(json({}, 429, { 'Retry-After': '600' }));
    await rejected;
    expect(await connection(testEnv)).toMatchObject({
      connected: 1,
      tenant_id: SECOND_PRACTICE,
      throttle_until: 0,
      refresh_lease_token: null,
    });
  });

  it('permits one refresh and preserves a verified grant when the refresh response omits scope', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const fetcher = vi.fn(async () => {
      entered.resolve();
      return release.promise;
    });
    const first = accessToken(testEnv, fetcher, NOW);
    await entered.promise;
    await expect(accessToken(testEnv, fetcher, NOW)).rejects.toMatchObject({
      code: 'REFRESH_BUSY',
    });
    release.resolve(
      json(
        token({
          access_token: 'rotated-access',
          refresh_token: 'rotated-refresh',
          scope: undefined,
        }),
      ),
    );
    expect(await first).toMatchObject({
      token: 'rotated-access',
      tokenRevision: 2,
      scopeEvidence: 'unchanged_refresh_grant',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await connection(testEnv))?.refresh_lease_token).toBeNull();
    expect(await accessToken(testEnv, provider(), NOW)).toMatchObject({ token: 'rotated-access' });
  });

  it('does not restore credentials if disconnect races a refresh', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const refreshed = accessToken(
      testEnv,
      vi.fn(async () => {
        entered.resolve();
        return release.promise;
      }),
      NOW,
    );
    const rejected = expect(refreshed).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    await entered.promise;
    await disconnect(testEnv, admin, NOW);
    release.resolve(json(token({ access_token: 'late-access', refresh_token: 'late-refresh' })));
    await rejected;
    expect(await connection(testEnv)).toMatchObject({
      connected: 0,
      encrypted_tokens: null,
      refresh_lease_token: null,
    });
  });

  it('requires reauthorisation if a refresh returns broader permissions', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const fetcher = provider({
      [TOKEN]: () => json(token({ scope: `${XPM_READ_SCOPES.join(' ')} practicemanager.time` })),
    });
    await expect(accessToken(testEnv, fetcher, NOW)).rejects.toMatchObject({ code: 'SCOPE' });
    expect((await connection(testEnv))?.reconnect_required).toBe(1);
    await expect(accessToken(testEnv, fetcher, NOW)).rejects.toMatchObject({ code: 'RECONNECT' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not retry a lost refresh or expose the underlying error', async () => {
    const testEnv = bindings();
    await connect(testEnv);
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    const initial = await connection(testEnv);
    const fetcher = vi.fn(async () => {
      throw new Error('sensitive transport fixture');
    });
    await expect(accessToken(testEnv, fetcher, NOW)).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.not.stringContaining('sensitive transport'),
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await connection(testEnv)).toMatchObject({
      encrypted_tokens: initial?.encrypted_tokens,
      refresh_lease_until: 0,
    });
  });

  it('rejects widening a smaller verified grant even within the requested allowlist', async () => {
    const testEnv = bindings();
    const minimumGrant = 'offline_access practicemanager.client.read practicemanager.job.read';
    await connect(testEnv, provider({ [TOKEN]: () => json(token({ scope: minimumGrant })) }));
    await env.DB.prepare('UPDATE xpm_read_connection SET expires_at=? WHERE id=1').bind(NOW).run();
    await expect(accessToken(testEnv, provider(), NOW)).rejects.toMatchObject({ code: 'SCOPE' });
    expect((await connection(testEnv))?.reconnect_required).toBe(1);
  });
});

describe('bounded client/job access proof', () => {
  it('reads only the confirmed practice and retains metadata without mutating live catalogues or Projects', async () => {
    const testEnv = bindings();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
        VALUES('40000000-0000-4000-8000-000000000901','retained-client-fixture','fyi','Retained client fixture',1,?,?,?)`,
      ).bind(NOW, NOW, NOW),
      env.DB.prepare(
        `INSERT INTO jobs(id,external_id,client_id,source,name,active,default_billable,created_at,updated_at,synced_at)
        VALUES('50000000-0000-4000-8000-000000000901','retained-job-fixture','40000000-0000-4000-8000-000000000901','fyi','Retained job fixture',1,1,?,?,?)`,
      ).bind(NOW, NOW, NOW),
      env.DB.prepare(
        `INSERT INTO users(id,access_subject,email,display_name,role,created_at,updated_at,last_seen_at)
        VALUES('30000000-0000-4000-8000-000000000901','legacy-owner-fixture','legacy-owner@example.test','Legacy owner fixture','admin',?,?,?)`,
      ).bind(NOW, NOW, NOW),
      env.DB.prepare(
        `INSERT INTO xero_connections VALUES(1,?,'Legacy practice fixture','legacy-encrypted-token-fixture','30000000-0000-4000-8000-000000000901',?,?)`,
      ).bind(PRACTICE, NOW, NOW),
      env.DB.prepare(
        "UPDATE xero_projects_connection SET tenant_name='Historical Projects fixture',encrypted_tokens='projects-encrypted-token-fixture' WHERE id=1",
      ),
    ]);
    const before = {
      clients: await env.DB.prepare('SELECT * FROM clients').all(),
      jobs: await env.DB.prepare('SELECT * FROM jobs').all(),
      projects: await env.DB.prepare('SELECT * FROM xero_projects_connection').all(),
      legacy: await env.DB.prepare('SELECT * FROM xero_connections').all(),
    };
    const current = await connect(testEnv, provider(), SECOND_PRACTICE);
    const fetcher = provider({
      [CLIENTS]: () =>
        json({
          status: 'OK',
          clients: [{}, {}],
          pagination: { links: { next: 'https://unexpected.example.test/next' } },
        }),
    });
    const result = await runReadProof(
      testEnv,
      admin,
      { tenantId: SECOND_PRACTICE, expectedRevision: current.connection_revision },
      fetcher,
      NOW,
    );
    expect(result).toMatchObject({
      status: 'completed',
      clients: { count: 2, paginationPresent: true },
      jobs: { count: 1 },
      readOnly: true,
      catalogueComplete: false,
      entityFieldsValidated: false,
      paginationFollowed: false,
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([CONNECTIONS, CLIENTS, JOBS]);
    for (const [url, init] of fetcher.mock.calls) {
      expect(init?.method).toBe('GET');
      expect(init?.body).toBeUndefined();
      expect(init?.headers).not.toHaveProperty('Cookie');
      if (String(url) !== CONNECTIONS)
        expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(SECOND_PRACTICE);
    }
    const proof = await env.DB.prepare('SELECT * FROM xpm_read_proofs WHERE id=?')
      .bind(result.id)
      .first();
    expect(proof).toMatchObject({
      status: 'completed',
      client_count: 2,
      job_count: 1,
      scope_evidence: 'token_response',
      allowed_scopes_json: JSON.stringify(XPM_READ_SCOPES),
    });
    expect(JSON.stringify(proof)).not.toMatch(/fixture-access-token|fixture-refresh-token/);
    expect((await env.DB.prepare('SELECT * FROM clients').all()).results).toEqual(
      before.clients.results,
    );
    expect((await env.DB.prepare('SELECT * FROM jobs').all()).results).toEqual(before.jobs.results);
    expect((await env.DB.prepare('SELECT * FROM xero_projects_connection').all()).results).toEqual(
      before.projects.results,
    );
    expect((await env.DB.prepare('SELECT * FROM xero_connections').all()).results).toEqual(
      before.legacy.results,
    );
  });

  it('rejects stale or substituted practice selections before making remote requests', async () => {
    const current = await connect(),
      fetcher = provider();
    for (const input of [
      { tenantId: SECOND_PRACTICE, expectedRevision: current.connection_revision },
      { tenantId: PRACTICE, expectedRevision: current.connection_revision - 1 },
    ])
      await expect(runReadProof(bindings(), admin, input, fetcher, NOW)).rejects.toMatchObject({
        code: 'CONNECTION_CHANGED',
      });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('stops before the next resource when Xero ignores the empty-field projection', async () => {
    const current = await connect();
    const fetcher = provider({
      [CLIENTS]: () => json({ status: 'OK', clients: [{ name: 'unexpected entity fixture' }] }),
    });
    await expect(
      runReadProof(
        bindings(),
        admin,
        { tenantId: PRACTICE, expectedRevision: current.connection_revision },
        fetcher,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PROJECTION' });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([CONNECTIONS, CLIENTS]);
    const proof = await env.DB.prepare('SELECT * FROM xpm_read_proofs').first();
    expect(proof).toMatchObject({
      status: 'failed',
      client_count: null,
      job_count: null,
      error_code: 'PROJECTION',
    });
    expect(JSON.stringify(proof)).not.toContain('unexpected entity fixture');
  });

  it('rechecks tenant type/connection membership before any practice-data read', async () => {
    const current = await connect();
    const fetcher = provider({
      [CONNECTIONS]: () => json(choices().filter((item) => item.tenantType !== 'PRACTICEMANAGER')),
    });
    await expect(
      runReadProof(
        bindings(),
        admin,
        { tenantId: PRACTICE, expectedRevision: current.connection_revision },
        fetcher,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'PRACTICE_REVOKED' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await connection(bindings()))?.reconnect_required).toBe(1);
  });

  it.each([
    [
      'XML',
      () =>
        new Response('<Response><Status>OK</Status></Response>', {
          headers: { 'Content-Type': 'application/xml' },
        }),
      'RESPONSE',
    ],
    ['error envelope', () => json({ status: 'ERROR', jobs: [] }), 'RESPONSE'],
    ['missing list', () => json({ status: 'OK' }), 'RESPONSE'],
    ['invalid items', () => json({ status: 'OK', jobs: [null] }), 'RESPONSE'],
    [
      'malformed pagination',
      () => json({ status: 'OK', jobs: [], pagination: 'next' }),
      'RESPONSE',
    ],
    [
      'invalid JSON',
      () => new Response('{', { headers: { 'Content-Type': 'application/json' } }),
      'RESPONSE',
    ],
    [
      'oversize response',
      () => json({ status: 'OK', jobs: [], padding: 'x'.repeat(300_000) }),
      'RESPONSE_LIMIT',
    ],
    [
      'redirect',
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://unexpected.example.test' },
        }),
      'XERO_HTTP',
    ],
  ])(
    'records %s as a failed partial proof, never a successful empty catalogue',
    async (_label, response, code) => {
      const current = await connect();
      const fetcher = provider({ [JOBS]: response });
      await expect(
        runReadProof(
          bindings(),
          admin,
          { tenantId: PRACTICE, expectedRevision: current.connection_revision },
          fetcher,
          NOW,
        ),
      ).rejects.toMatchObject({ code });
      expect(
        await env.DB.prepare(
          'SELECT status,client_count,job_count,error_code FROM xpm_read_proofs',
        ).first(),
      ).toEqual({ status: 'failed', client_count: null, job_count: null, error_code: code });
      expect(fetcher).toHaveBeenCalledTimes(3);
    },
  );

  it('honours a persisted rate-limit pause without immediately repeating requests', async () => {
    const current = await connect();
    const fetcher = provider({
      [CLIENTS]: () => json({ message: 'provider fixture' }, 429, { 'Retry-After': '120' }),
    });
    const input = { tenantId: PRACTICE, expectedRevision: current.connection_revision };
    await expect(runReadProof(bindings(), admin, input, fetcher, NOW)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 120,
    });
    await expect(runReadProof(bindings(), admin, input, fetcher, NOW + 1000)).rejects.toMatchObject(
      { code: 'RATE_LIMIT' },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await connection(bindings()))?.throttle_until).toBe(NOW + 120_000);
  });

  it('does not publish success if disconnect races the reads', async () => {
    const current = await connect();
    const fetcher = provider({
      [CLIENTS]: async () => {
        await disconnect(bindings(), admin, NOW);
        return json({ status: 'OK', clients: [] });
      },
    });
    await expect(
      runReadProof(
        bindings(),
        admin,
        { tenantId: PRACTICE, expectedRevision: current.connection_revision },
        fetcher,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([CONNECTIONS, CLIENTS]);
    expect(await env.DB.prepare('SELECT status,error_code FROM xpm_read_proofs').first()).toEqual({
      status: 'failed',
      error_code: 'CONNECTION_CHANGED',
    });
  });

  it('starts a Retry-After pause at response receipt, not at the earlier proof start', async () => {
    const current = await connect();
    let clock = NOW;
    const fetcher = provider({
      [CLIENTS]: () => {
        clock += 12_000;
        return json({}, 429, { 'Retry-After': '10' });
      },
    });
    const input = { tenantId: PRACTICE, expectedRevision: current.connection_revision };
    await expect(
      runReadProof(bindings(), admin, input, fetcher, () => clock),
    ).rejects.toMatchObject({ code: 'RATE_LIMIT', retryAfterSeconds: 10 });
    expect((await connection(bindings()))?.throttle_until).toBe(NOW + 22_000);
    await expect(
      runReadProof(bindings(), admin, input, fetcher, () => clock),
    ).rejects.toMatchObject({ code: 'RATE_LIMIT', retryAfterSeconds: 10 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('persists a pause returned by the mandatory connections read', async () => {
    const current = await connect();
    const fetcher = provider({ [CONNECTIONS]: () => json({}, 429, { 'Retry-After': '30' }) });
    const input = { tenantId: PRACTICE, expectedRevision: current.connection_revision };
    await expect(runReadProof(bindings(), admin, input, fetcher, NOW)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });
    expect((await connection(bindings()))?.throttle_until).toBe(NOW + 30_000);
    await expect(runReadProof(bindings(), admin, input, fetcher, NOW + 1000)).rejects.toMatchObject(
      { code: 'RATE_LIMIT' },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops an already-running proof before its next GET after a concurrent rate limit', async () => {
    const current = await connect();
    const entered = deferred<void>(),
      release = deferred<Response>();
    const waitingFetcher = provider({
      [CONNECTIONS]: async () => {
        entered.resolve();
        return release.promise;
      },
    });
    const input = { tenantId: PRACTICE, expectedRevision: current.connection_revision };
    const waiting = runReadProof(bindings(), admin, input, waitingFetcher, NOW);
    const waitingFailure = expect(waiting).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    await entered.promise;
    const rateLimited = provider({ [CONNECTIONS]: () => json({}, 429, { 'Retry-After': '60' }) });
    await expect(runReadProof(bindings(), admin, input, rateLimited, NOW)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });
    release.resolve(json(choices()));
    await waitingFailure;
    expect(waitingFetcher.mock.calls.map(([url]) => String(url))).toEqual([CONNECTIONS]);
    expect(rateLimited.mock.calls.map(([url]) => String(url))).toEqual([CONNECTIONS]);
  });
});

const app = createApp(async (request) => {
  const email = request.headers.get('x-test-email');
  if (!email) throw new Error('Missing test identity');
  return {
    subject: `fixture:${email}`,
    entraObjectId: `fixture:${email}`,
    email,
    displayName: 'Synthetic fixture',
  };
});
function workerBindings(overrides: Partial<Env> = {}): Env {
  return {
    ...bindings(),
    ASSETS: { fetch: async () => new Response('fixture') } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: 'https://fixture.cloudflareaccess.com',
    ACCESS_AUD: 'fixture-audience',
    ALLOWED_EMAIL_DOMAIN: 'example.test',
    ADMIN_EMAILS: admin.email,
    REPORT_VIEWER_EMAILS: 'reviewer@example.test',
    RESEND_API_KEY: 'fixture',
    EMAIL_FROM: 'reports@example.test',
    WEEKLY_REPORT_RECIPIENT: 'reports@example.test',
    REPORT_TEST_RECIPIENT: 'test@example.test',
    ...overrides,
  };
}
async function call(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) {
  const execution = createExecutionContext();
  const response = await app.fetch(
    new Request(`${ORIGIN}${path}`, init),
    workerBindings(overrides),
    execution,
  );
  await waitOnExecutionContext(execution);
  return response;
}
async function session(email = admin.email) {
  const response = await call('/api/session', { headers: { 'X-Test-Email': email } });
  const body = (await response.json()) as { csrfToken: string };
  return {
    'X-Test-Email': email,
    Cookie: response.headers.get('Set-Cookie')!.split(';')[0],
    'X-CSRF-Token': body.csrfToken,
    'Content-Type': 'application/json',
  };
}

describe('admin-only existing-session XPM proof routes', () => {
  it('enforces app authentication, admin permissions, CSRF and the default-off gate', async () => {
    const fetcher = provider();
    vi.stubGlobal('fetch', fetcher);
    expect((await call('/api/xpm-read/status')).status).toBe(401);
    const staffHeaders = await session(employee.email);
    for (const [path, method] of [
      ['/status', 'GET'],
      ['/oauth/start', 'POST'],
      ['/oauth/callback', 'GET'],
      ['/practice', 'POST'],
      ['/proof', 'POST'],
      ['/disconnect', 'POST'],
    ])
      expect(
        (
          await call(`/api/xpm-read${path}`, {
            method,
            headers: staffHeaders,
            ...(method === 'POST' ? { body: '{}' } : {}),
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await call('/api/xpm-read/oauth/start', {
          method: 'POST',
          headers: { 'X-Test-Email': admin.email },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          '/api/xpm-read/oauth/start',
          { method: 'POST', headers: await session(), body: '{}' },
          { XPM_READ_ENABLED: undefined },
        )
      ).status,
    ).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('can complete OAuth selection and bounded proof using the documented session requests', async () => {
    const fetcher = provider();
    vi.stubGlobal('fetch', fetcher);
    const headers = await session();
    const startResponse = await call('/api/xpm-read/oauth/start', {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(startResponse.status).toBe(200);
    const start = (await startResponse.json()) as { authorisationUrl: string };
    const state = new URL(start.authorisationUrl).searchParams.get('state');
    const callback = await call(`/api/xpm-read/oauth/callback?state=${state}&code=fixture`, {
      headers,
    });
    expect(callback.status).toBe(303);
    expect(callback.headers.get('Location')).toBe('/?setup=xpm-read');
    const pendingStatus = (await (await call('/api/xpm-read/status', { headers })).json()) as {
      pending: { pendingId: string }[];
    };
    const selection = await call('/api/xpm-read/practice', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pendingId: pendingStatus.pending[0].pendingId,
        tenantId: SECOND_PRACTICE,
        confirmation: SECOND_PRACTICE,
      }),
    });
    expect(selection.status).toBe(200);
    const current = (await (await call('/api/xpm-read/status', { headers })).json()) as {
      connection: { revision: number };
    };
    const result = await call('/api/xpm-read/proof', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        tenantId: SECOND_PRACTICE,
        expectedRevision: current.connection.revision,
      }),
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      readOnly: true,
      status: 'completed',
      catalogueComplete: false,
    });
    const invalid = await call('/api/xpm-read/proof', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        tenantId: SECOND_PRACTICE,
        expectedRevision: current.connection.revision,
        method: 'POST',
        path: '/time.api/add',
      }),
    });
    expect(invalid.status).toBe(400);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1); // OAuth exchange only.
    const disconnected = await call('/api/xpm-read/disconnect', {
      method: 'POST',
      headers,
      body: '{"confirmation":true}',
    });
    expect(await disconnected.json()).toEqual({ disconnected: true, remoteConsentRevoked: false });
    expect((await connection(bindings()))?.encrypted_tokens).toBeNull();
  });
});
