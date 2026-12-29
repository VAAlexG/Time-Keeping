import { afterEach, describe, expect, it, vi } from 'vitest';
import { xpmReadScopes } from '../src/xpm-read-contracts';
import { verifiedXpmAuthorisationUrl } from '../src/xpm-read-api';
import {
  verifiedRuntimeAuthorisationUrl,
  xpmRequest,
  xpmRuntimeScopes,
  runtimeStatusSchema,
} from '../src/xpm-runtime-api';

const origin = 'https://timekeeper.example.test';
function authorisation() {
  const url = new URL('https://login.xero.com/identity/connect/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'synthetic-runtime-client',
    redirect_uri: `${origin}/api/xpm/oauth/callback`,
    scope: xpmRuntimeScopes.join(' '),
    state: 'synthetic-state',
  }).toString();
  return url;
}
afterEach(() => vi.unstubAllGlobals());

describe('runtime consent and mutation client', () => {
  it('accepts only the explicit runtime grant and keeps the original proof verifier strict', () => {
    const url = authorisation();
    expect(verifiedRuntimeAuthorisationUrl(url.href, origin)).toBe(url.href);
    expect(() => verifiedXpmAuthorisationUrl(url.href, origin)).toThrow();
  });
  it('requires an explicit catalogue-only profile and checks the exact requested URL against it', () => {
    const response = {
      enabled: true,
      configured: true,
      readOnly: true,
      purpose: 'catalogue-only',
      automaticWrites: false,
      allowedScopes: xpmReadScopes,
      pending: [],
      connection: null,
    };
    expect(runtimeStatusSchema.safeParse(response).success).toBe(true);
    for (const changes of [
      { allowedScopes: xpmRuntimeScopes },
      { readOnly: false },
      { purpose: 'catalogue-and-reviewed-time' },
      { resetConsentAvailable: true },
    ])
      expect(runtimeStatusSchema.safeParse({ ...response, ...changes }).success).toBe(false);
    const url = authorisation();
    expect(() => verifiedRuntimeAuthorisationUrl(url.href, origin, true)).toThrow();
    url.searchParams.set('scope', xpmReadScopes.join(' '));
    expect(verifiedRuntimeAuthorisationUrl(url.href, origin, true)).toBe(url.href);
    expect(() => verifiedRuntimeAuthorisationUrl(url.href, origin)).toThrow();
    expect(() => verifiedXpmAuthorisationUrl(url.href, origin)).toThrow();
    url.searchParams.set('scope', xpmReadScopes.join(' ') + ' practicemanager.time');
    expect(() => verifiedRuntimeAuthorisationUrl(url.href, origin, true)).toThrow();
  });
  it.each([
    (url: URL) =>
      url.searchParams.set('scope', `${xpmRuntimeScopes.join(' ')} accounting.transactions`),
    (url: URL) =>
      url.searchParams.set(
        'scope',
        xpmRuntimeScopes.filter((scope) => scope !== 'practicemanager.time').join(' '),
      ),
    (url: URL) => url.searchParams.set('redirect_uri', `${origin}/api/xpm-read/oauth/callback`),
    (url: URL) =>
      url.searchParams.set('redirect_uri', 'https://other.example.test/api/xpm/oauth/callback'),
    (url: URL) => url.searchParams.append('state', 'second'),
    (url: URL) => {
      url.hostname = 'login.xero.com.example.test';
    },
    (url: URL) => {
      url.username = 'not-allowed';
    },
  ])('rejects altered consent destinations and grant shapes', (alter) => {
    const url = authorisation();
    alter(url);
    expect(() => verifiedRuntimeAuthorisationUrl(url.href, origin)).toThrow();
  });
  it('sends a mutation once with session and CSRF, and never follows a redirect', async () => {
    const fetcher = vi.fn(async () => Response.json({ state: 'accepted' }));
    vi.stubGlobal('fetch', fetcher);
    await expect(
      xpmRequest('/api/xpm-time/deliveries/test/send', 'synthetic-csrf', { confirmation: 'test' }),
    ).resolves.toEqual({ state: 'accepted' });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]).toEqual([
      '/api/xpm-time/deliveries/test/send',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: expect.objectContaining({ 'X-CSRF-Token': 'synthetic-csrf' }),
      }),
    ]);
  });
  it('does not retry after an uncertain network response or a provider error', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce(
        Response.json(
          { code: 'RATE_LIMIT', error: 'Wait for the recorded retry time.' },
          { status: 429, headers: { 'Retry-After': '60' } },
        ),
      );
    vi.stubGlobal('fetch', fetcher);
    await expect(
      xpmRequest('/api/xpm-time/deliveries/test/send', 'csrf', { confirmation: 'test' }),
    ).rejects.toMatchObject({ code: 'NETWORK' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(xpmRequest('/api/xpm-time/staff', 'csrf')).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      status: 429,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('rejects missing CSRF and unrelated integration paths before fetching', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(
      xpmRequest('/api/xpm/disconnect', '', { confirmation: true }),
    ).rejects.toMatchObject({ code: 'SESSION' });
    await expect(xpmRequest('/api/projects/oauth/start', 'csrf', {})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
