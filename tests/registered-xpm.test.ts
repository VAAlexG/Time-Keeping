import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { createApp } from '../worker/index';
import type { Env } from '../worker/env';
import { registeredXpm } from '../worker/registered-xpm';
import { XPM_READ_SCOPES } from '../server/xpm-read/types';

const origin = 'https://versatiletimekeeping.com.au';
const email = 'owner@example.test';
const profile: Env = {
  DB: env.DB,
  ASSETS: {} as Fetcher,
  ACCESS_AUD: 'test',
  ACCESS_TEAM_DOMAIN: 'test.example.test',
  ALLOWED_EMAIL_DOMAIN: 'example.test',
  ADMIN_EMAILS: email,
  REPORT_VIEWER_EMAILS: '',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  WEEKLY_REPORT_RECIPIENT: '',
  REPORT_TEST_RECIPIENT: '',
  XPM_USE_REGISTERED_APP: 'true',
  XPM_CATALOGUE_ONLY: 'true',
  XPM_ENABLED: 'true',
  XPM_CATALOGUE_ENABLED: 'true',
  XPM_TIME_ENABLED: 'false',
  XPM_CONSENT_RESET_ENABLED: 'false',
  XPM_READ_ENABLED: 'false',
  XERO_ENABLED: 'false',
  XPM_REDIRECT_URI: origin + '/api/xpm/oauth/callback',
  XERO_CLIENT_ID: 'registered-fixture',
  XERO_CLIENT_SECRET: 'synthetic-registered-secret',
  XPM_TOKEN_KEY: btoa('x'.repeat(32)),
  XERO_TOKEN_KEY: btoa('z'.repeat(32)),
};

describe('registered live catalogue application', () => {
  it('isolates the production callback, keys and read-only profile on every request', () => {
    const live = registeredXpm(profile, origin);
    expect(live.XPM_CLIENT_ID).toBe(profile.XERO_CLIENT_ID);
    expect(live.XPM_CLIENT_SECRET).toBe(profile.XERO_CLIENT_SECRET);
    expect(live.XPM_TOKEN_KEY).toBe(profile.XPM_TOKEN_KEY);
    expect(profile.XPM_CLIENT_ID).toBeUndefined();
    const privateProfile = { ...profile, XPM_USE_REGISTERED_APP: undefined };
    expect(registeredXpm(privateProfile, origin)).toBe(privateProfile);
    for (const [name, value] of Object.entries({
      XPM_TOKEN_KEY: profile.XERO_TOKEN_KEY,
      XPM_CLIENT_SECRET: 'conflicting',
      XERO_CLIENT_ID: undefined,
      XERO_CLIENT_SECRET: undefined,
      XPM_CATALOGUE_ONLY: undefined,
      XPM_PILOT_TEAM: '[]',
      XPM_REDIRECT_URI: origin + '/other-callback',
      XPM_READ_ENABLED: 'true',
      XERO_ENABLED: 'true',
      XPM_TIME_ENABLED: 'true',
      XPM_CONSENT_RESET_ENABLED: 'true',
      XPM_CATALOGUE_ENABLED: 'false',
    })) {
      const settings = registeredXpm({ ...profile, [name]: value }, origin);
      expect(settings.XPM_ENABLED, name).toBe('false');
      expect(settings.XPM_TIME_ENABLED, name).toBe('false');
      expect(settings.XPM_CLIENT_SECRET, name).toBeUndefined();
    }
    expect(registeredXpm(profile, origin + '.example.test').XPM_ENABLED).toBe('false');
  });

  it('starts only the client and job read flow through the mounted live routes', async () => {
    const app = createApp(async () => ({
      subject: 'synthetic-admin',
      email,
      displayName: 'Admin',
    }));
    const status = await app.fetch(new Request(origin + '/api/xpm/status'), profile);
    expect(status.status).toBe(200);
    const body = await status.text();
    expect(body).not.toContain(profile.XERO_CLIENT_SECRET);
    expect(JSON.parse(body)).toMatchObject({
      enabled: true,
      configured: true,
      readOnly: true,
      automaticWrites: false,
      allowedScopes: [...XPM_READ_SCOPES],
    });
    const response = await app.fetch(
      new Request(origin + '/api/xpm/oauth/start', {
        method: 'POST',
        headers: {
          Cookie: 'timekeeper.csrf=fixture',
          'X-CSRF-Token': 'fixture',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ permissionsConfirmed: true, catalogueOnly: true }),
      }),
      profile,
    );
    expect(response.status).toBe(200);
    const { authorisationUrl } = (await response.json()) as { authorisationUrl: string };
    const url = new URL(authorisationUrl);
    expect(url.origin).toBe('https://login.xero.com');
    expect(url.searchParams.get('client_id')).toBe(profile.XERO_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(profile.XPM_REDIRECT_URI);
    expect(url.searchParams.get('scope')).toBe(XPM_READ_SCOPES.join(' '));
    expect(authorisationUrl).not.toContain(profile.XERO_CLIENT_SECRET);
    expect(profile.XPM_CLIENT_ID).toBeUndefined();
  });
});
