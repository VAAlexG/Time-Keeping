import { describe, expect, it, vi } from 'vitest';
import { CLIENT_FIELDS, fetchActiveClientIds } from '../server/xpm-catalogue/catalogue';
import type { CatalogueAuth } from '../server/xpm-catalogue/types';
import { XPM_READ_SCOPES } from '../server/xpm-read/types';
import { XPM_SCOPES } from '../server/xpm/types';

const auth: CatalogueAuth = {
  token: 'synthetic-runtime-token',
  tenantId: '10000000-0000-4000-8000-000000000001',
  connectionId: '20000000-0000-4000-8000-000000000001',
  connectionRevision: 7,
  scopeProfile: 'runtime',
  scopes: XPM_SCOPES,
};
const endpoint = 'https://api.xero.com/practicemanager/3.1/client.api/paged-list';
const first = endpoint + '?pageSize=200';
const next = first + '&pageToken=next%2Bpage';
const client = (i: number) => ({
  uuid: `ABCDEF00-0000-F000-1000-${i.toString().padStart(12, '0')}`,
  name: 'Same display name',
  isArchived: 'No',
  isDeleted: 'No',
});
function page(clients: unknown[], continuation?: string) {
  return { status: 'OK', clients, pagination: { links: { first, next: continuation } } };
}

describe('active XPM client IDs for group sync', () => {
  it('reads 200 + 147 active clients using the runtime hooks and no job or detail requests', async () => {
    const clients = Array.from({ length: 347 }, (_, i) => client(i));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(page(clients.slice(0, 200), next)))
      .mockResolvedValueOnce(Response.json(page(clients.slice(200))));
    const beforeRequest = vi.fn(async () => {});
    const afterResponse = vi.fn(async () => {});
    const ids = await fetchActiveClientIds(auth, { fetcher, beforeRequest, afterResponse });
    expect(ids).toEqual(new Set(clients.map((item) => item.uuid.toLowerCase())));
    expect(beforeRequest).toHaveBeenCalledTimes(2);
    expect(afterResponse).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [index, [request, init]] of fetcher.mock.calls.entries()) {
      const url = new URL(String(request));
      expect(url.origin + url.pathname).toBe(endpoint);
      expect(url.searchParams.get('fields')).toBe(CLIENT_FIELDS);
      expect(url.searchParams.get('pageSize')).toBe('200');
      expect(url.searchParams.get('pageToken')).toBe(index ? 'next+page' : null);
      expect(init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' });
      expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(auth.tenantId);
    }
  });

  it('allows the catalogue-only runtime without widening permissions or accepting proof credentials', async () => {
    const fetcher = vi.fn(async () => Response.json(page([client(1)])));
    const restricted = { ...auth, catalogueOnly: true, scopes: XPM_READ_SCOPES };
    expect(await fetchActiveClientIds(restricted, { fetcher })).toEqual(
      new Set([client(1).uuid.toLowerCase()]),
    );
    await expect(
      fetchActiveClientIds({ ...restricted, scopes: XPM_SCOPES }, { fetcher }),
    ).rejects.toMatchObject({ code: 'SCOPE' });
    await expect(
      fetchActiveClientIds({ ...restricted, scopeProfile: 'read' }, { fetcher }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_AUTH' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('requires the runtime grant before requesting any client data', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      fetchActiveClientIds({ ...auth, scopeProfile: 'read', scopes: XPM_READ_SCOPES }, { fetcher }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_AUTH' });
    await expect(
      fetchActiveClientIds({ ...auth, scopes: XPM_READ_SCOPES }, { fetcher }),
    ).rejects.toMatchObject({ code: 'SCOPE' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['duplicate identity', page([client(1)]), 'CATALOGUE_DUPLICATE'],
    ['deleted client', page([{ ...client(2), isDeleted: 'Yes' }]), 'CATALOGUE_SCOPE'],
    ['archived client', page([{ ...client(2), isArchived: 'Yes' }]), 'CATALOGUE_SCOPE'],
    ['missing pagination', { status: 'OK', clients: [] }, 'CATALOGUE_RESPONSE'],
    ['repeated token', page([client(2)], next), 'CATALOGUE_RESPONSE'],
  ] as const)('discards the first page on a second page with %s', async (_label, body, code) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(page([client(1)], next)))
      .mockResolvedValueOnce(Response.json(body));
    await expect(fetchActiveClientIds(auth, { fetcher })).rejects.toMatchObject({ code });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([{ status: 206 }, { status: 200, headers: { 'Content-Range': 'items 0-0/2' } }])(
    'rejects partial HTTP responses even with valid JSON %j',
    async (init) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(page([client(1)]), init));
      await expect(fetchActiveClientIds(auth, { fetcher })).rejects.toMatchObject({
        code: 'CATALOGUE_RESPONSE',
      });
    },
  );

  it('forwards throttling to the caller without retrying or publishing partial results', async () => {
    const throttled = new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(page([client(1)], next)))
      .mockResolvedValueOnce(throttled);
    const afterResponse = vi.fn(async (_response: Response) => {});
    await expect(fetchActiveClientIds(auth, { fetcher, afterResponse })).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 90,
    });
    expect(afterResponse).toHaveBeenLastCalledWith(throttled);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
