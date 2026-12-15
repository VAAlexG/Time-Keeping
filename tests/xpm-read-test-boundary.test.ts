import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../worker';
import type { Env } from '../worker/env';
import testWorker from '../worker/xpm-read-test';
import { XPM_READ_SCOPES } from '../server/xpm-read/types';

const ORIGIN = 'https://xpm-test.example.test';
const CALLBACK = `${ORIGIN}/api/xpm-read/oauth/callback`;
const ADMIN = 'boundary-admin@example.test';
const STAFF = 'boundary-staff@example.test';
const PRACTICE = '10000000-0000-4000-8000-000000000001';
const CONNECTION = '20000000-0000-4000-8000-000000000001';
const TOKEN = 'https://identity.xero.com/connect/token';
const CONNECTIONS = 'https://api.xero.com/connections';
const PRIVATE_MARKER = 'synthetic-provider-detail-must-not-escape';

const identity = vi.fn(async (request: Request) => {
  const email = request.headers.get('x-test-email');
  if (!email) throw new Error('Missing fixture identity');
  return { subject: `boundary:${email}`, email, displayName: 'Boundary fixture' };
});
const app = createApp(identity, { xpmReadOnly: true });

function bindings(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    ASSETS: { fetch: async () => new Response('fixture assets') } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: 'https://boundary-fixture.cloudflareaccess.com',
    ACCESS_AUD: 'isolated-boundary-audience',
    ALLOWED_EMAIL_DOMAIN: 'example.test',
    ADMIN_EMAILS: ADMIN,
    REPORT_VIEWER_EMAILS: '',
    RESEND_API_KEY: 'synthetic-unused-mail-key',
    EMAIL_FROM: 'reports@example.test',
    WEEKLY_REPORT_RECIPIENT: 'reports@example.test',
    REPORT_TEST_RECIPIENT: 'test@example.test',
    XPM_READ_ENABLED: 'true',
    XPM_READ_CLIENT_ID: 'synthetic-read-client',
    XPM_READ_CLIENT_SECRET: 'synthetic-read-secret',
    XPM_READ_REDIRECT_URI: CALLBACK,
    XPM_READ_TOKEN_KEY: btoa('01234567890123456789012345678901'),
    ...overrides,
  };
}

async function call(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {},
  target = app,
) {
  const execution = createExecutionContext();
  const response = await target.fetch(
    new Request(`${ORIGIN}${path}`, init),
    bindings(overrides),
    execution,
  );
  await waitOnExecutionContext(execution);
  return response;
}

async function session(email = ADMIN) {
  const response = await call('/api/session', { headers: { 'X-Test-Email': email } });
  const body = (await response.json()) as { csrfToken: string };
  return {
    'X-Test-Email': email,
    Cookie: response.headers.get('Set-Cookie')!.split(';')[0],
    'X-CSRF-Token': body.csrfToken,
    'Content-Type': 'application/json',
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function provider(overrides: Partial<Record<string, () => Response | Promise<Response>>> = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('manual');
    if (overrides[url]) return overrides[url]!();
    if (url === TOKEN)
      return json({
        access_token: 'synthetic-access-token',
        refresh_token: 'synthetic-refresh-token',
        token_type: 'Bearer',
        expires_in: 1800,
        scope: XPM_READ_SCOPES.join(' '),
      });
    if (url === CONNECTIONS)
      return json([
        {
          id: CONNECTION,
          tenantId: PRACTICE,
          tenantType: 'PRACTICEMANAGER',
          tenantName: 'Practice fixture',
        },
      ]);
    throw new Error('Unexpected fixture provider request');
  });
}

async function callbackUrl() {
  const response = await call('/api/xpm-read/oauth/start', {
    method: 'POST',
    headers: await session(),
    body: '{}',
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { authorisationUrl: string };
  const state = new URL(body.authorisationUrl).searchParams.get('state')!;
  const url = new URL(CALLBACK);
  url.search = new URLSearchParams({ state, code: PRIVATE_MARKER }).toString();
  return url;
}

async function expectLanding(response: Response, error?: string) {
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe(
    '/?setup=xpm-read' + (error ? `&xpm_error=${error}` : ''),
  );
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
  expect(await response.text()).not.toContain(PRIVATE_MARKER);
  expect(JSON.stringify([...response.headers])).not.toContain(PRIVATE_MARKER);
}

beforeEach(async () => {
  identity.mockClear();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM xpm_read_oauth_states'),
    env.DB.prepare('DELETE FROM xpm_read_events'),
    env.DB.prepare('DELETE FROM xpm_read_proofs'),
    env.DB.prepare('DELETE FROM xpm_read_connection'),
    env.DB.prepare('INSERT INTO xpm_read_connection(id) VALUES(1)'),
  ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unexpected outbound fixture request');
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isolated Practice Manager test deployment boundary', () => {
  it('exports no scheduler and keeps real Access authentication ahead of D1', async () => {
    expect(testWorker).not.toHaveProperty('scheduled');
    expect(typeof testWorker.fetch).toBe('function');
    const prepare = vi.fn(() => {
      throw new Error('Database must remain untouched');
    });
    const execution = createExecutionContext();
    const response = await testWorker.fetch(
      new Request(`${ORIGIN}/api/health`),
      bindings({
        DB: { prepare } as unknown as D1Database,
        LOCAL_DEV_IDENTITY_EMAIL: ADMIN,
      }),
      execution,
    );
    await waitOnExecutionContext(execution);
    expect(response.status).toBe(401);
    expect(prepare).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an otherwise signed Access token for another deployment audience', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const issuer = 'https://boundary-audience-fixture.cloudflareaccess.com';
    const jwk = { ...(await exportJWK(publicKey)), kid: 'boundary-key', alg: 'RS256' };
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`${issuer}/cdn-cgi/access/certs`);
      return json({ keys: [jwk] });
    });
    vi.stubGlobal('fetch', fetcher);
    const signed = await new SignJWT({
      iss: issuer,
      aud: 'different-deployment-audience',
      sub: 'boundary-admin',
      email: ADMIN,
      type: 'app',
      exp: Math.floor(Date.now() / 1000) + 300,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'boundary-key' })
      .sign(privateKey);
    const prepare = vi.fn(() => {
      throw new Error('Database must remain untouched');
    });
    const execution = createExecutionContext();
    const response = await testWorker.fetch(
      new Request(`${ORIGIN}/api/session`, { headers: { 'cf-access-jwt-assertion': signed } }),
      bindings({ ACCESS_TEAM_DOMAIN: issuer, DB: { prepare } as unknown as D1Database }),
      execution,
    );
    await waitOnExecutionContext(execution);
    expect(response.status).toBe(401);
    expect(prepare).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('blocks legacy reads and side effects before identity, D1 or providers even with legacy bindings', async () => {
    const prepare = vi.fn(() => {
      throw new Error('Database must remain untouched');
    });
    const poisoned = {
      DB: { prepare } as unknown as D1Database,
      XERO_ENABLED: 'true',
      XERO_CLIENT_ID: 'synthetic-legacy-client',
      XERO_CLIENT_SECRET: 'synthetic-legacy-secret',
      FYI_ACCESS_ID: 'synthetic-legacy-fyi',
      FYI_ACCESS_SECRET: 'synthetic-legacy-secret',
    };
    for (const [method, path] of [
      ['GET', '/api/dashboard'],
      ['GET', '/api/catalog'],
      ['GET', '/api/users'],
      ['GET', '/api/admin/practice'],
      ['GET', `/api/projects/oauth/callback?code=${PRIVATE_MARKER}`],
      ['POST', '/api/admin/fyi-sync'],
      ['POST', '/api/admin/catalog-import'],
      ['POST', '/api/projects/outbox/process'],
      ['POST', '/api/projects/billing/refresh'],
      ['POST', '/api/reports/test-email'],
      ['POST', '/api/close'],
      ['POST', '/api/clock-in'],
      ['POST', '/api/entries'],
      ['PUT', '/api/entries/fixture'],
      ['DELETE', '/api/entries/fixture'],
      ['POST', '/api/schedule/templates'],
      ['POST', '/api/admin/close-amendments/fixture/finalize'],
    ]) {
      const response = await call(path, { method, headers: { 'X-Test-Email': ADMIN } }, poisoned);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: 'This test deployment only supports Practice Manager connection checks.',
        code: 'TEST_ROUTE_DISABLED',
      });
    }
    expect(identity).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not widen its boundary for wrong methods or future XPM endpoints', async () => {
    for (const [method, path] of [
      ['POST', '/api/session'],
      ['HEAD', '/api/health'],
      ['POST', '/api/xpm-read/status'],
      ['GET', '/api/xpm-read/oauth/start'],
      ['POST', '/api/xpm-read/oauth/callback'],
      ['GET', '/api/xpm-read/practice'],
      ['GET', '/api/xpm-read/proof'],
      ['GET', '/api/xpm-read/disconnect'],
      ['OPTIONS', '/api/xpm-read/proof'],
      ['POST', '/api/xpm-read/time'],
      ['GET', '/api/xpm-read/status/'],
    ]) {
      const response = await call(path, { method, headers: { 'X-Test-Email': ADMIN } });
      expect(response.status).toBe(404);
      if (method !== 'HEAD')
        expect(await response.json()).toHaveProperty('code', 'TEST_ROUTE_DISABLED');
    }
    expect(identity).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('provides a setup-only session and distinguishes disabled from unconfigured status', async () => {
    const response = await call('/api/session', { headers: { 'X-Test-Email': ADMIN } });
    expect(await response.json()).toMatchObject({
      authenticated: true,
      deploymentMode: 'xpm-read-test',
      user: { role: 'admin' },
      csrfToken: expect.any(String),
    });
    expect(response.headers.get('Set-Cookie')).toMatch(/HttpOnly/i);
    expect(response.headers.get('Set-Cookie')).toMatch(/SameSite=Strict/i);
    const headers = { 'X-Test-Email': ADMIN };
    expect(
      await (await call('/api/xpm-read/status', { headers }, { XPM_READ_ENABLED: 'false' })).json(),
    ).toMatchObject({ enabled: false });
    expect(
      await (
        await call('/api/xpm-read/status', { headers }, { XPM_READ_CLIENT_SECRET: undefined })
      ).json(),
    ).toMatchObject({ enabled: true, configured: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains authentication, administrator checks and CSRF on the permitted routes', async () => {
    expect((await call('/api/xpm-read/status')).status).toBe(401);
    const staff = await session(STAFF);
    for (const [method, path] of [
      ['GET', '/status'],
      ['POST', '/oauth/start'],
      ['GET', '/oauth/callback'],
      ['POST', '/practice'],
      ['POST', '/proof'],
      ['POST', '/disconnect'],
    ])
      expect((await call('/api/xpm-read' + path, { method, headers: staff })).status).toBe(403);
    const headers = await session();
    for (const invalid of [
      { 'X-Test-Email': ADMIN },
      { ...headers, 'X-CSRF-Token': 'incorrect-fixture-token' },
    ])
      expect(
        (await call('/api/xpm-read/oauth/start', { method: 'POST', headers: invalid })).status,
      ).toBe(403);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_read_oauth_states').first()).toEqual(
      { n: 0 },
    );
    expect((await call('/api/xpm-read/oauth/start', { method: 'POST', headers })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_read_oauth_states').first()).toEqual(
      { n: 1 },
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('leaves the ordinary app catalogue route available outside isolated mode', async () => {
    const response = await call(
      '/api/catalog',
      { headers: { 'X-Test-Email': ADMIN } },
      {},
      createApp(identity),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty('clients');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('OAuth callback lands safely on the admin connection screen', () => {
  it('returns a fixed landing URL and leaves selection and proof as explicit later actions', async () => {
    const fetcher = provider();
    vi.stubGlobal('fetch', fetcher);
    const url = await callbackUrl();
    const response = await call(url.pathname + url.search, { headers: { 'X-Test-Email': ADMIN } });
    await expectLanding(response);
    const status = (await (
      await call('/api/xpm-read/status', { headers: { 'X-Test-Email': ADMIN } })
    ).json()) as {
      connection: { connected: boolean };
      pending: { choices: { tenantId: string }[] }[];
      latestProof: unknown;
    };
    expect(status.connection.connected).toBe(false);
    expect(status.pending).toHaveLength(1);
    expect(status.pending[0].choices[0].tenantId).toBe(PRACTICE);
    expect(status.latestProof).toBeNull();
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([TOKEN, CONNECTIONS]);
    await expectLanding(
      await call(url.pathname + url.search, { headers: { 'X-Test-Email': ADMIN } }),
      'expired',
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['declined', 'declined'],
    ['missing-state', 'expired'],
    ['disabled', 'configuration'],
    ['unconfigured', 'configuration'],
    ['no-practice', 'no-practice'],
    ['wide-scope', 'scope'],
    ['rate-limit', 'rate-limit'],
    ['network-error', 'failed'],
  ])(
    'maps %s to a fixed safe code without reflecting callback or provider text',
    async (scenario, expected) => {
      const responses: Partial<Record<string, () => Response>> = {};
      if (scenario === 'no-practice') responses[CONNECTIONS] = () => json([]);
      if (scenario === 'wide-scope')
        responses[TOKEN] = () =>
          json({
            access_token: PRIVATE_MARKER,
            refresh_token: PRIVATE_MARKER,
            token_type: 'Bearer',
            expires_in: 1800,
            scope: XPM_READ_SCOPES.join(' ') + ' accounting.transactions',
          });
      if (scenario === 'rate-limit')
        responses[TOKEN] = () => json({ detail: PRIVATE_MARKER }, 429, { 'Retry-After': '60' });
      if (scenario === 'network-error')
        responses[TOKEN] = () => {
          throw new Error(PRIVATE_MARKER);
        };
      const fetcher = provider(responses);
      vi.stubGlobal('fetch', fetcher);
      const url = await callbackUrl();
      if (scenario === 'declined') {
        url.searchParams.set('error', PRIVATE_MARKER);
        url.searchParams.set('error_description', PRIVATE_MARKER);
      }
      if (scenario === 'missing-state') url.searchParams.delete('state');
      const overrides =
        scenario === 'disabled'
          ? { XPM_READ_ENABLED: 'false' }
          : scenario === 'unconfigured'
            ? { XPM_READ_CLIENT_SECRET: undefined }
            : {};
      const response = await call(
        url.pathname + url.search,
        { headers: { 'X-Test-Email': ADMIN } },
        overrides,
      );
      await expectLanding(response, expected);
      if (['declined', 'missing-state', 'disabled', 'unconfigured'].includes(scenario))
        expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('maps unexpected local failures to the generic landing code without error leakage', async () => {
    const url = await callbackUrl();
    const guardedDatabase = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            if (sql.includes('xpm_read_oauth_states')) throw new Error(PRIVATE_MARKER);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const response = await call(
      url.pathname + url.search,
      { headers: { 'X-Test-Email': ADMIN } },
      { DB: guardedDatabase },
    );
    await expectLanding(response, 'failed');
    expect(fetch).not.toHaveBeenCalled();
  });
});
