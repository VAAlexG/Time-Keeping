import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAccessIdentity } from '../worker/access';
import type { Env } from '../worker/env';

let signingKey: CryptoKey;
let publicKey: JWK;
let testEnv: Env;
let issuerSequence = 0;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  signingKey = keys.privateKey;
  publicKey = { ...(await exportJWK(keys.publicKey)), kid: 'access-fixture', alg: 'RS256' };
});

beforeEach(() => {
  // A distinct issuer avoids sharing the verifier's JWKS cache between cases.
  testEnv = {
    ACCESS_TEAM_DOMAIN: `https://timekeeper-test-${++issuerSequence}.cloudflareaccess.com`,
    ACCESS_AUD: 'timekeeper-test-audience',
  } as Env;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`${testEnv.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
      return new Response(JSON.stringify({ keys: [publicKey] }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

function claims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: testEnv.ACCESS_TEAM_DOMAIN,
    aud: testEnv.ACCESS_AUD,
    sub: 'access-fixture-user',
    email: 'staff@example.test',
    name: 'Fixture Staff',
    type: 'app',
    iat: now,
    exp: now + 300,
  };
}

async function requestWithToken(payload: JWTPayload): Promise<Request> {
  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'access-fixture' })
    .sign(signingKey);
  return new Request('https://timekeeper.example.test/api/session', {
    headers: { 'cf-access-jwt-assertion': token },
  });
}

describe('Cloudflare Access token boundary', () => {
  it('accepts a signed, unexpired application token for this issuer and audience', async () => {
    const identity = await verifyAccessIdentity(await requestWithToken(claims()), testEnv);
    expect(identity).toMatchObject({
      subject: 'access-fixture-user',
      email: 'staff@example.test',
      displayName: 'Fixture Staff',
    });
  });

  it('rejects a signed token without an expiration', async () => {
    const payload = claims();
    delete payload.exp;
    await expect(verifyAccessIdentity(await requestWithToken(payload), testEnv)).rejects.toThrow();
  });

  it('rejects an expired token even when its signature is valid', async () => {
    const payload = { ...claims(), exp: Math.floor(Date.now() / 1000) - 60 };
    await expect(verifyAccessIdentity(await requestWithToken(payload), testEnv)).rejects.toThrow();
  });

  it.each([
    ['issuer', { iss: 'https://another-team.cloudflareaccess.com' }],
    ['audience', { aud: 'another-application' }],
    ['token type', { type: 'service' }],
  ])('rejects a signed token with the wrong %s', async (_label, override) => {
    await expect(
      verifyAccessIdentity(await requestWithToken({ ...claims(), ...override }), testEnv),
    ).rejects.toThrow();
  });

  it('does not use the local identity shortcut on a deployed hostname', async () => {
    await expect(
      verifyAccessIdentity(new Request('https://timekeeper.example.test/api/session'), {
        ...testEnv,
        LOCAL_DEV_IDENTITY_EMAIL: 'admin@example.test',
      }),
    ).rejects.toThrow('Cloudflare Access token is missing');
    expect(fetch).not.toHaveBeenCalled();
  });
});
