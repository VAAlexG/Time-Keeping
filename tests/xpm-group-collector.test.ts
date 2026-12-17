import { describe, expect, it, vi } from 'vitest';
import { fetchXpmGroups } from '../server/xpm-groups/collector';
import { XpmProblem } from '../server/xpm/types';

const base = 'https://api.xero.com/practicemanager/3.1/clientgroup.api/';
const auth = {
  accessToken: 'synthetic-access-token',
  tenantId: '12340000-0000-4000-8000-000000000001',
};
// XPM uses GUIDs, including identifiers without RFC UUID version and variant bits.
const group = (n: number) => ({
  uuid: `aa000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  name: `Group ${n}`,
});
const client = (n: number) => ({
  uuid: `bb000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  name: `Client ${n}`,
});
const list = (n: number) => ({
  status: 'OK',
  groups: Array.from({ length: n }, (_, i) => group(i + 1)),
});
const detail = (n: number, clients: unknown[] = []) => ({
  status: 'OK',
  group: { ...group(n), clients },
});
function provider(...responses: unknown[]) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    if (!responses.length) throw new Error('Unexpected provider request');
    const value = responses.shift();
    return value instanceof Response ? value : Response.json(value);
  });
}

describe('XPM client group collection', () => {
  it('reads every listed group with at most three simultaneous GETs and deterministic output', async () => {
    let active = 0;
    let peak = 0;
    const beforeRequest = vi.fn(async () => {});
    const afterResponse = vi.fn(async () => {});
    const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/list')) {
        const groups = list(21)
          .groups.reverse()
          .map((row) => ({ ...row, uuid: row.uuid.toUpperCase(), taxable: 'No' }));
        return Response.json({ status: 'OK', groups });
      }
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      const id = Number(url.pathname.slice(-12));
      const result = detail(
        id,
        id === 1
          ? [client(2), { ...client(1), uuid: client(1).uuid.toUpperCase() }]
          : id === 2
            ? [client(1)]
            : [],
      );
      return Response.json({ status: 'OK', group: { ...result.group, taxable: 'Yes' } });
    });

    const groups = await fetchXpmGroups(auth, { fetcher, beforeRequest, afterResponse });
    expect(groups).toEqual(
      list(21).groups.map((row, i) => ({
        ...row,
        clients: i === 0 ? [client(1), client(2)] : i === 1 ? [client(1)] : [],
      })),
    );
    expect(peak).toBe(3);
    expect(fetcher).toHaveBeenCalledTimes(22);
    expect(beforeRequest).toHaveBeenCalledTimes(22);
    expect(afterResponse).toHaveBeenCalledTimes(22);
    for (const [i, [input, init]] of fetcher.mock.calls.entries()) {
      const url = new URL(String(input));
      expect(url.origin + url.pathname).toBe(base + (i === 0 ? 'list' : `get/${group(i).uuid}`));
      expect([...url.searchParams]).toEqual([
        ['fields', i === 0 ? 'uuid,name' : 'uuid,name,clients.uuid,clients.name'],
      ]);
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' });
      expect(init?.body).toBeUndefined();
      expect(init?.signal).toBeDefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${auth.accessToken}`);
      expect(headers.get('Xero-Tenant-Id')).toBe(auth.tenantId);
      expect(headers.get('Accept')).toBe('application/json');
      expect(headers.get('Content-Type')).toBe('application/json');
    }
  });

  it('accepts an explicit successful empty group list', async () => {
    const fetcher = provider(list(0));
    await expect(fetchXpmGroups(auth, { fetcher })).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed credentials before any request', async () => {
    const fetcher = provider();
    for (const override of [
      { tenantId: 'invalid' },
      { accessToken: 'bad\nheader' },
      { accessToken: '' },
    ]) {
      await expect(fetchXpmGroups({ ...auth, ...override }, { fetcher })).rejects.toBeInstanceOf(
        XpmProblem,
      );
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'ERROR', groups: [], message: 'PRIVATE' },
    { status: 'OK' },
    { status: 'OK', groups: null },
    { ...list(1), pagination: { links: { next: 'https://PRIVATE.invalid' } } },
    { status: 'OK', groups: [{ ...group(1), uuid: 'https://PRIVATE.invalid' }] },
    { status: 'OK', groups: [group(1), { ...group(1), uuid: group(1).uuid.toUpperCase() }] },
    { status: 'OK', groups: [{ ...group(1), name: '   ' }] },
  ])('refuses invalid or incomplete list data before fetching any detail %#', async (body) => {
    const fetcher = provider(body);
    const result = fetchXpmGroups(auth, { fetcher });
    await expect(result).rejects.toMatchObject({
      code: 'GROUP_LIST_RESPONSE',
      message: expect.stringContaining('list'),
    });
    await expect(result).rejects.not.toThrow('PRIVATE');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 'ERROR', message: 'PRIVATE' },
    { status: 'OK', group: group(1) },
    { status: 'OK', group: { ...group(1), clients: null } },
    { status: 'OK', group: { ...group(1), name: 'PRIVATE', clients: [] } },
    detail(2),
    detail(1, [client(1), { ...client(1), uuid: client(1).uuid.toUpperCase() }]),
    detail(1, [{ ...client(1), uuid: 'invalid' }]),
    detail(1, [{ ...client(1), name: 'PRIVATE\n' }]),
    detail(1, [{ ...client(1), email: 'PRIVATE' }]),
    { ...detail(1), pagination: {} },
    new Response('<html>PRIVATE</html>'),
    new Response('{PRIVATE', { headers: { 'Content-Type': 'application/json' } }),
    Response.json(detail(1), { status: 206 }),
  ])('rejects mismatched or incomplete group details without echoing data %#', async (body) => {
    const fetcher = provider(list(4), body, detail(2), detail(3), detail(4));
    const result = fetchXpmGroups(auth, { fetcher });
    await expect(result).rejects.toMatchObject({
      code: 'GROUP_DETAIL_RESPONSE',
      message: expect.stringContaining('detail'),
    });
    await expect(result).rejects.not.toThrow('PRIVATE');
    await expect(result).rejects.not.toHaveProperty('groups');
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('honours rate limits at receipt, drains in-flight hooks and stops before another batch', async () => {
    const now = Date.parse('2026-12-17T00:00:00Z');
    const pause = new Response('PRIVATE', {
      status: 429,
      headers: { 'Retry-After': new Date(now + 35000).toUTCString() },
    });
    const shorter = new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
    const fetcher = provider(list(5), { status: 'ERROR' }, shorter, pause, detail(4), detail(5));
    const seen: number[] = [];
    const afterResponse = async (response: Response) => {
      await Promise.resolve();
      seen.push(response.status);
    };
    await expect(
      fetchXpmGroups(auth, { fetcher, afterResponse, clock: () => now }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      status: 429,
      retryAfterSeconds: 35,
    });
    expect(seen).toEqual([200, 200, 429, 429]);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('stops at a failed connection check before dispatching another request', async () => {
    const fetcher = provider(list(1), detail(1));
    const beforeRequest = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new XpmProblem('CONNECTION_CHANGED', 'Practice changed.', 409));
    await expect(fetchXpmGroups(auth, { fetcher, beforeRequest })).rejects.toMatchObject({
      code: 'CONNECTION_CHANGED',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not follow redirects or retry network failures', async () => {
    const redirect = provider(
      list(1),
      new Response(null, { status: 302, headers: { Location: 'https://example.invalid' } }),
    );
    await expect(fetchXpmGroups(auth, { fetcher: redirect })).rejects.toMatchObject({
      code: 'XERO_HTTP',
    });
    expect(redirect).toHaveBeenCalledTimes(2);
    const failed = vi.fn(async () => {
      throw new Error('PRIVATE');
    });
    await expect(fetchXpmGroups(auth, { fetcher: failed })).rejects.toMatchObject({
      code: 'NETWORK',
    });
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('rejects excessive groups before detail requests and counts memberships across groups', async () => {
    const fetcher = provider(list(41));
    await expect(fetchXpmGroups(auth, { fetcher })).rejects.toMatchObject({ code: 'GROUP_LIMIT' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const members = Array.from({ length: 5001 }, (_, i) => client(i));
    await expect(
      fetchXpmGroups(auth, { fetcher: provider(list(2), detail(1, members), detail(2, members)) }),
    ).rejects.toMatchObject({ code: 'GROUP_LIMIT' });
  });

  it('bounds total bytes even if every individual response fits', async () => {
    const padding = ' '.repeat(1500000);
    const fetcher = provider(
      list(7),
      ...Array.from(
        { length: 6 },
        (_, i) =>
          new Response(JSON.stringify(detail(i + 1)) + padding, {
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    await expect(fetchXpmGroups(auth, { fetcher })).rejects.toMatchObject({
      code: 'GROUP_LIMIT',
      message: expect.stringContaining('total response size'),
    });
    expect(fetcher).toHaveBeenCalledTimes(7);
  });

  it('cancels oversized streams regardless of the declared size', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
      },
      cancel,
    });
    const fetcher = provider(
      new Response(stream, {
        headers: { 'Content-Type': 'application/json', 'Content-Length': '10' },
      }),
    );
    await expect(fetchXpmGroups(auth, { fetcher })).rejects.toMatchObject({ code: 'GROUP_LIMIT' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
