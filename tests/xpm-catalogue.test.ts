import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_FIELDS,
  CURRENT_JOB_FIELDS,
  fetchXpmCatalogue,
} from '../server/xpm-catalogue/catalogue';
import type { CatalogueAuth, CatalogueLimits } from '../server/xpm-catalogue/types';
import { XPM_READ_SCOPES } from '../server/xpm-read/types';
import { XPM_SCOPES } from '../server/xpm/types';

const CLIENT_URL = 'https://api.xero.com/practicemanager/3.1/client.api/paged-list';
const JOB_URL = 'https://api.xero.com/practicemanager/3.1/job.api/current';
const NOW = Date.parse('2026-12-12T00:00:00Z');
const TENANT = '10000000-0000-4000-8000-000000000001';
const CONNECTION = '20000000-0000-4000-8000-000000000001';
const CLIENT_A = '30000000-0000-4000-8000-00000000000a';
const CLIENT_B = '30000000-0000-4000-8000-00000000000b';
const JOB_A = '40000000-0000-4000-8000-00000000000a';
const JOB_B = '40000000-0000-4000-8000-00000000000b';
const auth: CatalogueAuth = {
  token: 'synthetic-read-token',
  tenantId: TENANT,
  connectionId: CONNECTION,
  connectionRevision: 7,
  scopes: XPM_READ_SCOPES,
};

// Shapes follow the official paged-client/current + detailed-job JSON contracts.
// Values are synthetic; the published client's truncated UUID is not copied.
function client(uuid = CLIENT_A, overrides: Record<string, unknown> = {}) {
  return {
    uuid,
    name: 'Example client',
    clientCode: '',
    exportCode: 'EXAMPLE',
    isArchived: 'No',
    isDeleted: 'No',
    ...overrides,
  };
}
function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 'J000159',
    uuid: JOB_A,
    name: 'Example annual accounts',
    state: 'A custom practice state',
    client: { uuid: CLIENT_A, name: 'Example client' },
    ...overrides,
  };
}
function link(token?: string, pageSize = 2) {
  const url = new URL(CLIENT_URL);
  url.searchParams.set('pageSize', String(pageSize));
  if (token !== undefined) url.searchParams.set('pageToken', token);
  return url.toString();
}
function page(clients: unknown[] = [client()], next?: string, pageSize = 2) {
  return {
    status: 'OK',
    clients,
    pagination: {
      links: { first: link(undefined, pageSize), ...(next === undefined ? {} : { next }) },
    },
  };
}
function jobs(items: unknown[] = [job()]) {
  return { status: 'OK', jobs: items };
}
function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
function provider(...responses: (Response | unknown)[]) {
  let index = 0;
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    if (index >= responses.length) throw new Error('Unexpected extra provider request.');
    const value = responses[index++];
    return value instanceof Response ? value : json(value);
  });
}
function collect(fetcher: typeof fetch, limits: Partial<CatalogueLimits> = {}) {
  return fetchXpmCatalogue(auth, { fetcher, clock: () => NOW, limits: { pageSize: 2, ...limits } });
}

describe('XPM catalogue scope and minimum-field transport', () => {
  it('traverses client pages, keeps job number distinct from UUID and returns only a complete scoped snapshot', async () => {
    const first = page([client(CLIENT_A.toUpperCase())], link('opaque+/token=='));
    const second = page([client(CLIENT_B)]);
    const current = jobs([
      job(),
      job({ id: 'J000232', uuid: JOB_B, client: { uuid: CLIENT_B, name: 'Second client' } }),
    ]);
    const fetcher = provider(first, second, current);
    const result = await collect(fetcher);

    expect(result).toMatchObject({
      schemaVersion: 1,
      source: 'xpm',
      tenantType: 'PRACTICEMANAGER',
      tenantId: TENANT,
      connectionId: CONNECTION,
      connectionRevision: 7,
      scope: { clients: 'nonArchivedNonDeleted', jobs: 'current' },
      endpointTraversalComplete: true,
      pointInTime: false,
      authoritativeForDeactivation: false,
      clientPages: 2,
      requests: 3,
      startedAt: NOW,
      completedAt: NOW,
      responseBytes: new TextEncoder().encode(
        JSON.stringify(first) + JSON.stringify(second) + JSON.stringify(current),
      ).byteLength,
    });
    expect(result.clients.map((row) => row.clientUuid)).toEqual([CLIENT_A, CLIENT_B]);
    expect(result.currentJobs[0]).toEqual({
      jobUuid: JOB_A,
      jobNumber: 'J000159',
      name: 'Example annual accounts',
      state: 'A custom practice state',
      clientUuid: CLIENT_A,
      clientName: 'Example client',
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.clients)).toBe(true);
    expect(Object.isFrozen(result.currentJobs[0])).toBe(true);
    expect(JSON.stringify(result)).not.toContain(auth.token);

    const urls = fetcher.mock.calls.map(([input]) => new URL(String(input)));
    expect(urls[0].origin + urls[0].pathname).toBe(CLIENT_URL);
    expect(urls[0].searchParams.get('pageSize')).toBe('2');
    expect(urls[0].searchParams.get('fields')).toBe(CLIENT_FIELDS);
    expect(urls[0].searchParams.has('pageToken')).toBe(false);
    expect(urls[1].searchParams.get('pageToken')).toBe('opaque+/token==');
    expect(urls[1].searchParams.get('fields')).toBe(CLIENT_FIELDS);
    expect(urls[2].origin + urls[2].pathname).toBe(JOB_URL);
    expect(urls[2].searchParams.get('fields')).toBe(CURRENT_JOB_FIELDS);
    expect(urls[2].searchParams.get('detailed')).toBe('true');
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' });
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(TENANT);
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${auth.token}`);
      expect(new Headers(init?.headers).get('Accept')).toBe('application/json');
      expect(init?.signal).toBeDefined();
    }
  });

  it('accepts a genuinely empty scoped catalogue only with explicit successful envelopes and terminal pagination', async () => {
    const result = await collect(provider(page([]), jobs([])));
    expect(result.clients).toEqual([]);
    expect(result.currentJobs).toEqual([]);
    expect(result.requests).toBe(2);
    expect(result.endpointTraversalComplete).toBe(true);
    expect(result.authoritativeForDeactivation).toBe(false);
  });

  it('keeps omitted flags/codes/state unknown, empty codes intact and names out of identity matching', async () => {
    const result = await collect(
      provider(
        page([{ uuid: CLIENT_A, name: 'New client label', clientCode: '' }]),
        jobs([job({ state: undefined, client: { uuid: CLIENT_A, name: 'Older client label' } })]),
      ),
    );
    expect(result.clients[0]).toEqual({
      clientUuid: CLIENT_A,
      name: 'New client label',
      clientCode: '',
      exportCode: null,
      isArchived: null,
      isDeleted: null,
    });
    expect(result.currentJobs[0]).toMatchObject({ clientUuid: CLIENT_A, state: null });
  });

  it.each([
    { tenantId: [TENANT] },
    { connectionId: null },
    { connectionRevision: '7' },
    { connectionRevision: 0 },
    { token: [auth.token] },
    { token: 'token\r\nOther: injected' },
    { scopes: ['practicemanager.client.read'] },
    { scopes: [...XPM_READ_SCOPES, 'practicemanager.job.write'] },
  ])('rejects invalid connection context before any request: %j', async (overrides) => {
    const fetcher = provider();
    await expect(
      fetchXpmCatalogue({ ...auth, ...overrides } as CatalogueAuth, { fetcher }),
    ).rejects.toBeInstanceOf(Error);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { pageSize: 0 },
    { pageSize: 501 },
    { pageSize: [2] },
    { maxClientPages: 0.5 },
    { maxClients: '2' },
    { maxCurrentJobs: -1 },
    { maxResponseBytes: Number.NaN },
    { maxTotalResponseBytes: 17 * 1024 * 1024 },
    { unexpected: true },
  ])('rejects invalid traversal budgets before any request: %j', async (limits) => {
    const fetcher = provider();
    await expect(collect(fetcher, limits as Partial<CatalogueLimits>)).rejects.toMatchObject({
      code: 'CATALOGUE_CONFIG',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('XPM response completeness and paging boundaries', () => {
  it('rejects HTTP-200 domain errors without exposing provider content or an earlier page', async () => {
    const fetcher = provider(page([client()], link('second')), {
      status: 'ERROR',
      clients: [],
      errorDescription: 'PRIVATE-PROVIDER-MARKER',
    });
    let failure: unknown;
    try {
      await collect(fetcher);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: 'CATALOGUE_RESPONSE' });
    expect(String(failure)).not.toContain('PRIVATE-PROVIDER-MARKER');
    expect(failure).not.toHaveProperty('clients');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    `${CLIENT_URL}?pageSize=2&pageToken=next&fields=email`,
    `${CLIENT_URL}?pageSize=3&pageToken=next`,
    `${CLIENT_URL}?pageSize=2&pageSize=2&pageToken=next`,
    `${CLIENT_URL}?pageSize=2&pageToken=next&pageToken=other`,
    `${CLIENT_URL}?pageSize=2&pageToken=next&modifiedsince=20000101`,
    `${CLIENT_URL}?pageSize=2`,
    `${CLIENT_URL}?pageSize=2&pageToken=`,
    `${CLIENT_URL}?pageSize=2&pageToken=%0A`,
    `${CLIENT_URL}?pageSize=2&pageToken=next#fragment`,
    'https://other.example.test/practicemanager/3.1/client.api/paged-list?pageSize=2&pageToken=next',
    'https://api.xero.com.evil.example.test/practicemanager/3.1/client.api/paged-list?pageSize=2&pageToken=next',
    'https://api.v3.practicemanager.web/practicemanager/3.1/client.api/paged-list?pageSize=2&pageToken=next',
    'https://user:password@api.xero.com/practicemanager/3.1/client.api/paged-list?pageSize=2&pageToken=next',
    'http://api.xero.com/practicemanager/3.1/client.api/paged-list?pageSize=2&pageToken=next',
    'https://api.xero.com/practicemanager/3.1/job.api/current?pageSize=2&pageToken=next',
    '/practicemanager/3.1/client.api/paged-list?pageSize=2&pageToken=next',
  ])('rejects unsafe or changed continuation metadata without following it: %s', async (next) => {
    const fetcher = provider(page([client()], next));
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'CATALOGUE_RESPONSE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    null,
    { links: {} },
    { links: { first: link('not-first') } },
    { links: { first: link(), next: null } },
    { links: { first: link(), next: [] } },
    { links: { first: link() }, hasMore: true },
  ])('does not infer completion from missing or unsupported pagination: %j', async (pagination) => {
    const fetcher = provider({ status: 'OK', clients: [], pagination });
    await expect(collect(fetcher)).rejects.toHaveProperty('code');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects a repeated opaque continuation even when the URL query ordering changes', async () => {
    const fetcher = provider(
      page([client()], link('repeat')),
      page([client(CLIENT_B)], `${CLIENT_URL}?pageToken=repeat&pageSize=2`),
    );
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'CATALOGUE_RESPONSE' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('rejects an empty intermediate page instead of treating it as the end', async () => {
    const fetcher = provider(page([], link('next')));
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'CATALOGUE_RESPONSE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops at the page budget with no success or extra call when a continuation remains', async () => {
    const fetcher = provider(page([client()], link('next')));
    await expect(collect(fetcher, { maxClientPages: 1 })).rejects.toMatchObject({
      code: 'CATALOGUE_LIMIT',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('accepts a full final page when the validated terminal metadata has no next link', async () => {
    const result = await collect(provider(page([client(), client(CLIENT_B)]), jobs([])), {
      maxClientPages: 1,
    });
    expect(result.clients).toHaveLength(2);
    expect(result.clientPages).toBe(1);
  });

  it('rejects a page larger than requested and enforces the separate total-client bound', async () => {
    const tooLarge = provider(page([client(), client(CLIENT_B)], undefined, 1));
    await expect(collect(tooLarge, { pageSize: 1 })).rejects.toMatchObject({
      code: 'CATALOGUE_LIMIT',
    });
    expect(tooLarge).toHaveBeenCalledTimes(1);
    const tooMany = provider(page([client()], link('next')), page([client(CLIENT_B)]));
    await expect(collect(tooMany, { maxClients: 1 })).rejects.toMatchObject({
      code: 'CATALOGUE_LIMIT',
    });
    expect(tooMany).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate client UUIDs across pages after case normalisation', async () => {
    const fetcher = provider(
      page([client()], link('next')),
      page([client(CLIENT_A.toUpperCase())]),
    );
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'CATALOGUE_DUPLICATE' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not interpret undocumented job pagination as a complete current-job list', async () => {
    const fetcher = provider(page(), { ...jobs(), pagination: { links: { next: 'opaque' } } });
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'CATALOGUE_PROJECTION' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('XPM catalogue field and reference validation', () => {
  it.each([
    { uuid: 'truncated-documentation-example' },
    { uuid: [CLIENT_A] },
    { name: '' },
    { name: 123 },
    { name: 'x'.repeat(513) },
    { clientCode: 123 },
    { exportCode: null },
    { isArchived: false },
    { isDeleted: 'maybe' },
    { isArchived: 'Yes' },
    { email: 'sensitive@example.test' },
  ])('rejects invalid client fields or ignored projections: %j', async (overrides) => {
    const fetcher = provider(page([client(CLIENT_A, overrides)]));
    await expect(collect(fetcher)).rejects.toHaveProperty('code');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { uuid: undefined },
    { uuid: 'J000159' },
    { id: 159 },
    { id: ' J000159 ' },
    { name: '\n' },
    { state: true },
    { client: { id: CLIENT_A, name: 'Example client' } },
    { client: { uuid: CLIENT_A, name: null } },
    { client: { uuid: CLIENT_A, name: 'Example client', email: 'sensitive@example.test' } },
  ])('requires stable job/client identities and supported useful fields: %j', async (overrides) => {
    await expect(collect(provider(page(), jobs([job(overrides)])))).rejects.toHaveProperty('code');
  });

  it.each([job({ id: 'J000232', uuid: JOB_A.toUpperCase() }), job({ id: 'J000159', uuid: JOB_B })])(
    'rejects duplicate job UUIDs or human numbers instead of merging them',
    async (duplicate) => {
      await expect(collect(provider(page(), jobs([job(), duplicate])))).rejects.toMatchObject({
        code: 'CATALOGUE_DUPLICATE',
      });
    },
  );

  it('reports an out-of-scope parent client as unresolved coverage, not as an empty or partial catalogue', async () => {
    const fetcher = provider(
      page(),
      jobs([
        job(),
        job({ id: 'J000232', uuid: JOB_B, client: { uuid: CLIENT_B, name: 'Outside subset' } }),
      ]),
    );
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'CATALOGUE_UNRESOLVED_CLIENT' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('verifies missing runtime parents individually without inferring their identity', async () => {
    const current = jobs([
      job({ client: { uuid: CLIENT_B, name: 'Job label only' } }),
      job({ id: 'J000232', uuid: JOB_B, client: { uuid: CLIENT_B, name: 'Other label' } }),
    ]);
    const fetcher = provider(page(), current, { status: 'OK', client: client(CLIENT_B) });
    const runtime = { ...auth, scopes: XPM_SCOPES, scopeProfile: 'runtime' as const };
    const result = await fetchXpmCatalogue(runtime, {
      fetcher,
      clock: () => NOW,
      limits: { pageSize: 2 },
    });
    expect(result.clients.map((row) => row.clientUuid)).toEqual([CLIENT_A, CLIENT_B]);
    expect(result.supplementalClientReads).toBe(1);
    expect(result.requests).toBe(3);
    const url = new URL(String(fetcher.mock.calls[2][0]));
    expect(url.origin + url.pathname).toBe(
      `https://api.xero.com/practicemanager/3.1/client.api/get/${CLIENT_B}`,
    );
    expect(url.searchParams.get('fields')).toBe(CLIENT_FIELDS);
    expect(fetcher.mock.calls[2][1]).toMatchObject({ method: 'GET', redirect: 'manual' });
  });

  it('blocks staging if a missing parent cannot be confirmed active and exact', async () => {
    const runtime = { ...auth, scopes: XPM_SCOPES, scopeProfile: 'runtime' as const };
    const current = jobs([job({ client: { uuid: CLIENT_B, name: 'Private client label' } })]);
    const details = [
      { status: 'OK', client: client(CLIENT_B, { isArchived: 'Yes' }) },
      { status: 'OK', client: client(CLIENT_B, { isDeleted: 'Yes' }) },
      { status: 'OK', client: client(CLIENT_B, { isArchived: undefined }) },
      { status: 'OK', client: client(CLIENT_A) },
      { status: 'ERROR' },
      new Response(null, { status: 404 }),
    ];
    for (const detail of details) {
      const fetcher = provider(page(), current, detail);
      const failed = fetchXpmCatalogue(runtime, { fetcher, limits: { pageSize: 2 } });
      await expect(failed).rejects.toMatchObject({
        code: 'CATALOGUE_UNRESOLVED_CLIENT',
        message: expect.stringContaining('J000159'),
      });
      await expect(failed).rejects.not.toHaveProperty(
        'message',
        expect.stringContaining('Private client label'),
      );
      expect(fetcher).toHaveBeenCalledTimes(3);
    }
  });

  it('enforces a separate current-job count bound without truncating', async () => {
    const fetcher = provider(page(), jobs([job(), job({ id: 'J000232', uuid: JOB_B })]));
    await expect(collect(fetcher, { maxCurrentJobs: 1 })).rejects.toMatchObject({
      code: 'CATALOGUE_LIMIT',
    });
  });
});

describe('XPM transport failures, response caps and retry boundaries', () => {
  it.each([
    new Response('<html>not JSON</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response('{', { headers: { 'Content-Type': 'application/json' } }),
    new Response(new Uint8Array([0xff]), { headers: { 'Content-Type': 'application/json' } }),
    json({ status: 'OK', clients: null }),
    json({ status: 'OK', clients: {} }),
    json({ status: 'OK' }),
  ])('fails malformed/non-JSON envelopes instead of supplying empty lists', async (response) => {
    const fetcher = provider(response);
    await expect(collect(fetcher)).rejects.toHaveProperty('code');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('bounds a streamed body without trusting Content-Length and cancels excessive data', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"status":"OK",'));
        controller.enqueue(new Uint8Array(256).fill(32));
        // Leave open: a body-limit rejection must cancel, not wait for completion.
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = provider(
      new Response(stream, {
        headers: { 'Content-Type': 'application/json', 'Content-Length': '1' },
      }),
    );
    await expect(collect(fetcher, { maxResponseBytes: 128 })).rejects.toMatchObject({
      code: 'CATALOGUE_LIMIT',
    });
    expect(cancelled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('cancels a non-JSON stream even when format validation fails before the first read', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html>'));
        // Intentionally open: validation must release the body instead of leaving it pending.
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = provider(new Response(stream, { headers: { 'Content-Type': 'text/html' } }));
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'RESPONSE' });
    expect(cancelled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('enforces aggregate streamed bytes across individually valid pages', async () => {
    const first = page([client()], link('next'));
    const second = page([client(CLIENT_B)]);
    const bytes = new TextEncoder().encode(
      JSON.stringify(first) + JSON.stringify(second),
    ).byteLength;
    const fetcher = provider(first, second);
    await expect(collect(fetcher, { maxTotalResponseBytes: bytes - 1 })).rejects.toMatchObject({
      code: 'CATALOGUE_LIMIT',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('cancels an HTTP failure body and never parses or exposes its private content', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('PRIVATE-ERROR-MARKER'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = provider(new Response(stream, { status: 503 }));
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'XERO_HTTP', status: 502 });
    expect(cancelled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not retry failed transport requests or forward redirects', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      throw new Error('PRIVATE-NETWORK-MARKER');
    });
    await expect(collect(fetcher)).rejects.toMatchObject({ code: 'NETWORK', status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['90', 90],
    ['nonsense', 60],
    ['99999999', 86400],
  ])('stops immediately on 429 and returns a bounded Retry-After (%s)', async (retry, seconds) => {
    const fetcher = provider(
      page([client()], link('next')),
      json({ error: 'PRIVATE-RATE-LIMIT-MARKER' }, 429, { 'Retry-After': retry }),
    );
    await expect(collect(fetcher)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      status: 429,
      retryAfterSeconds: seconds,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('calculates an HTTP-date retry pause from receipt rather than the earlier traversal start', async () => {
    let now = NOW;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      now += 60_000;
      return json({}, 429, { 'Retry-After': new Date(NOW + 90_000).toUTCString() });
    });
    await expect(fetchXpmCatalogue(auth, { fetcher, clock: () => now })).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 30,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
