import { describe, expect, it, vi } from 'vitest';
import {
  createXpmReadApi,
  verifiedXpmAuthorisationUrl,
  XpmReadApiError,
  xpmProblemMessage,
} from '../src/xpm-read-api';
import { xpmReadScopes, xpmReadStatusSchema, type XpmReadStatus } from '../src/xpm-read-contracts';
import {
  confirmedXpmPractice,
  currentXpmProof,
  pendingPracticeChoices,
  xpmCallbackMessage,
  xpmProofRequest,
} from '../src/xpm-read-setup';

const practiceId = '11111111-1111-4111-8111-111111111111';
const pendingId = '22222222-2222-4222-8222-222222222222';
const now = Date.parse('2026-12-11T00:00:00Z');
const origin = 'https://timekeeper.example.invalid';
function status(): XpmReadStatus {
  return {
    readOnly: true,
    coverage: 'bounded-response-only',
    catalogueComplete: false,
    enabled: true,
    configured: true,
    allowedScopes: [...xpmReadScopes],
    connection: {
      connected: true,
      reconnectRequired: false,
      tenantId: practiceId,
      tenantName: 'Example Practice',
      tenantType: 'PRACTICEMANAGER',
      revision: 3,
      grantedScopes: [...xpmReadScopes],
      throttleUntil: 0,
    },
    pending: [],
    latestProof: null,
  };
}
function pendingStatus(): XpmReadStatus {
  return {
    ...status(),
    pending: [
      {
        pendingId,
        expiresAt: now + 60_000,
        choices: [
          {
            connectionId: pendingId,
            tenantId: practiceId,
            tenantName: null,
            tenantType: 'PRACTICEMANAGER',
          },
        ],
      },
    ],
  };
}
function authorisation(): URL {
  const url = new URL('https://login.xero.com/identity/connect/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'example-client',
    redirect_uri: origin + '/api/xpm-read/oauth/callback',
    scope: xpmReadScopes.join(' '),
    state: 'example-one-use-state',
  }).toString();
  return url;
}

describe('XPM setup destination and fixed messages', () => {
  it('accepts only the expected Xero request and same-origin callback', () => {
    const url = authorisation();
    expect(verifiedXpmAuthorisationUrl(url.href, origin)).toBe(url.href);
  });
  it.each([
    'http://login.xero.com/identity/connect/authorize',
    'https://login.xero.com.example.invalid/identity/connect/authorize',
    'https://login.xero.com/identity/connect/authorize/extra',
    'https://someone@login.xero.com/identity/connect/authorize',
  ])('rejects an unsafe sign-in destination: %s', (destination) => {
    const url = new URL(destination);
    url.search = authorisation().search;
    expect(() => verifiedXpmAuthorisationUrl(url.href, origin)).toThrow(XpmReadApiError);
  });
  it('rejects broader scopes, duplicate parameters and a different callback origin', () => {
    const broad = authorisation();
    broad.searchParams.set('scope', xpmReadScopes.join(' ') + ' practicemanager.time');
    const duplicate = authorisation();
    duplicate.searchParams.append('state', 'second-state');
    const crossOrigin = authorisation();
    crossOrigin.searchParams.set(
      'redirect_uri',
      'https://other.example.invalid/api/xpm-read/oauth/callback',
    );
    for (const url of [broad, duplicate, crossOrigin])
      expect(() => verifiedXpmAuthorisationUrl(url.href, origin)).toThrow(XpmReadApiError);
  });
  it.each(['constructor', '__proto__', 'toString'])(
    'does not read object prototypes for %s',
    (code) => {
      expect(xpmCallbackMessage('?xpm_error=' + code)).toBeNull();
      expect(typeof xpmProblemMessage(code)).toBe('string');
      expect(xpmProblemMessage(code)).toContain('could not be completed');
    },
  );
  it('uses fixed callback messages without reflecting untrusted query text', () => {
    expect(xpmCallbackMessage('?setup=xpm-read&xpm_error=expired')).toContain('expired');
    expect(xpmCallbackMessage('?xpm_error=expired&xpm_error=failed')).toBeNull();
    expect(xpmCallbackMessage('?xpm_error=%3Cscript%3Eprovider-message')).toBeNull();
  });
});

describe('XPM practice confirmation and response provenance', () => {
  it('requires an explicit choice and exact UUID even for one practice', () => {
    const data = pendingStatus();
    const key = `${pendingId}:${practiceId}`;
    expect(confirmedXpmPractice(data, '', practiceId, now)).toBeNull();
    expect(confirmedXpmPractice(data, key, 'Example Practice', now)).toBeNull();
    expect(confirmedXpmPractice(data, key, pendingId, now)).toBeNull();
    expect(confirmedXpmPractice(data, key, practiceId, now)).toEqual({
      pendingId,
      tenantId: practiceId,
      confirmation: practiceId,
    });
    expect(xpmProofRequest(data, now)).toBeNull();
  });
  it('invalidates an expired choice and retains the correct pending authorisation identity', () => {
    const data = pendingStatus();
    const key = `${pendingId}:${practiceId}`;
    expect(pendingPracticeChoices(data, now + 60_000)).toEqual([]);
    expect(confirmedXpmPractice(data, key, practiceId, now + 60_000)).toBeNull();
    const nextId = '33333333-3333-4333-8333-333333333333';
    data.pending.push({ ...data.pending[0], pendingId: nextId });
    expect(confirmedXpmPractice(data, `${nextId}:${practiceId}`, practiceId, now)?.pendingId).toBe(
      nextId,
    );
  });
  it('blocks disabled, unconfigured, reconnect-required and rate-limited checks', () => {
    const data = status();
    expect(xpmProofRequest({ ...data, enabled: false }, now)).toBeNull();
    expect(xpmProofRequest({ ...data, configured: false }, now)).toBeNull();
    expect(
      xpmProofRequest(
        { ...data, connection: { ...data.connection!, reconnectRequired: true } },
        now,
      ),
    ).toBeNull();
    expect(
      xpmProofRequest(
        { ...data, connection: { ...data.connection!, throttleUntil: now + 1 } },
        now,
      ),
    ).toBeNull();
    expect(xpmProofRequest(data, now, now + 1)).toBeNull();
    expect(xpmProofRequest(data, now)).toEqual({ tenantId: practiceId, expectedRevision: 3 });
  });
  it('does not treat a persisted running row as an active process or another revision as current proof', () => {
    const data = status();
    data.latestProof = {
      id: pendingId,
      tenant_id: practiceId,
      connection_revision: 3,
      status: 'running',
      started_at: now - 86_400_000,
      finished_at: null,
      client_count: null,
      job_count: null,
      error_code: null,
    };
    expect(xpmProofRequest(data, now)).toEqual({ tenantId: practiceId, expectedRevision: 3 });
    expect(currentXpmProof(data)).toBe(data.latestProof);
    data.connection!.revision = 4;
    expect(currentXpmProof(data)).toBeNull();
  });
  it('rejects incomplete success records, preserves zero counts and strips unneeded server fields', () => {
    const data = status();
    const proof = {
      id: pendingId,
      tenant_id: practiceId,
      connection_revision: 3,
      status: 'completed',
      started_at: now,
      finished_at: now,
      client_count: 0,
      job_count: 2,
      error_code: null,
    };
    expect(
      xpmReadStatusSchema.parse({ ...data, latestProof: proof }).latestProof?.client_count,
    ).toBe(0);
    expect(
      xpmReadStatusSchema.safeParse({ ...data, latestProof: { ...proof, client_count: null } })
        .success,
    ).toBe(false);
    const parsed = xpmReadStatusSchema.parse({
      ...data,
      secret_internal_field: 'not-for-ui',
      connection: { ...data.connection, encrypted_tokens: 'not-for-ui' },
    });
    expect(JSON.stringify(parsed)).not.toContain('not-for-ui');
  });
});

describe('XPM setup API boundaries', () => {
  it('uses fixed same-origin POSTs with CSRF and explicit local-removal confirmation', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(Response.json({ disconnected: true, remoteConsentRevoked: false }));
    const api = createXpmReadApi('session-fixture', origin, fetcher);
    await api.disconnect();
    expect(fetcher).toHaveBeenCalledWith(
      '/api/xpm-read/disconnect',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        body: '{"confirmation":true}',
        headers: expect.objectContaining({ 'X-CSRF-Token': 'session-fixture' }),
      }),
    );
  });
  it('rejects a second concurrent action without queueing another POST', async () => {
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetcher = vi.fn().mockReturnValue(pending);
    const api = createXpmReadApi('session-fixture', origin, fetcher);
    const first = api.disconnect();
    await expect(api.disconnect()).rejects.toMatchObject({ code: 'BUSY' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    release(Response.json({ disconnected: true, remoteConsentRevoked: false }));
    await first;
  });
  it('rejects a mutation without a session token before contacting the server', async () => {
    const fetcher = vi.fn();
    await expect(createXpmReadApi('', origin, fetcher).disconnect()).rejects.toMatchObject({
      status: 401,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not display raw provider errors and preserves a bounded retry time', async () => {
    const started = Date.now();
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { code: 'RATE_LIMIT', error: 'provider-private-body' },
          { status: 429, headers: { 'Retry-After': '60' } },
        ),
      );
    const failure = await createXpmReadApi('session-fixture', origin, fetcher)
      .status()
      .catch((error: XpmReadApiError) => error);
    expect(failure).toBeInstanceOf(XpmReadApiError);
    const error = failure as XpmReadApiError;
    expect(error.message).not.toContain('provider-private-body');
    expect(error.retryAt).toBeGreaterThanOrEqual(started + 60_000);
    expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });
  it('does not turn a malformed success response into an empty successful setup', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ enabled: true }));
    await expect(
      createXpmReadApi('session-fixture', origin, fetcher).status(),
    ).rejects.toMatchObject({ code: 'RESPONSE' });
  });
});
