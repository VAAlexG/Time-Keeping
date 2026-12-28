import type { Env } from './env';

const LIVE_ORIGIN = 'https://versatiletimekeeping.com.au';

// The registered application is shared, but the practice grant, callback,
// encrypted tokens and encryption key belong exclusively to the XPM runtime.
export function registeredXpm(env: Env, url: string): Env {
  if (env.XPM_USE_REGISTERED_APP !== 'true') return env;
  const ready =
    new URL(url).origin === LIVE_ORIGIN &&
    env.XPM_REDIRECT_URI === LIVE_ORIGIN + '/api/xpm/oauth/callback' &&
    env.XPM_ENABLED === 'true' &&
    env.XPM_CATALOGUE_ENABLED === 'true' &&
    env.XPM_CATALOGUE_ONLY === 'true' &&
    env.XPM_TIME_ENABLED === 'false' &&
    env.XPM_READ_ENABLED === 'false' &&
    env.XPM_CONSENT_RESET_ENABLED === 'false' &&
    env.XERO_ENABLED === 'false' &&
    !env.XPM_PILOT_TEAM &&
    !env.XPM_CLIENT_ID &&
    !env.XPM_CLIENT_SECRET &&
    !!env.XERO_CLIENT_ID &&
    !!env.XERO_CLIENT_SECRET &&
    !!env.XPM_TOKEN_KEY &&
    env.XPM_TOKEN_KEY !== env.XERO_TOKEN_KEY &&
    env.XPM_TOKEN_KEY !== env.XPM_READ_TOKEN_KEY;
  // Never fall back to another OAuth profile on a partial rollout.
  if (!ready)
    return {
      ...env,
      XPM_ENABLED: 'false',
      XPM_CATALOGUE_ENABLED: 'false',
      XPM_TIME_ENABLED: 'false',
      XPM_CLIENT_ID: undefined,
      XPM_CLIENT_SECRET: undefined,
    };
  return { ...env, XPM_CLIENT_ID: env.XERO_CLIENT_ID, XPM_CLIENT_SECRET: env.XERO_CLIENT_SECRET };
}
