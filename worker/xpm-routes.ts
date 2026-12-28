import { Hono } from 'hono';
import { z } from 'zod';
import type { User } from '../server/types';
import {
  beginConnection,
  disconnect,
  finishConnection,
  selectPractice,
  status,
} from '../server/xpm/oauth';
import { XpmGrantScopeProblem, XpmProblem } from '../server/xpm/types';
import type { Env } from './env';

/** Only fixed diagnostic categories may appear in the browser return URL. */
export function runtimeCallbackOutcome(error: unknown): string {
  if (error instanceof XpmGrantScopeProblem) return error.outcome;
  const outcomes: Record<string, string> = {
    CONSENT_DECLINED: 'declined',
    OAUTH_STATE: 'expired',
    OAUTH_CODE: 'expired',
    NO_PRACTICE: 'no-practice',
    SCOPE: 'scope',
    DISABLED: 'configuration',
    CONFIGURATION: 'configuration',
    MIGRATION: 'configuration',
    RATE_LIMIT: 'rate-limit',
    TOKEN_INVALID_CLIENT: 'token-invalid-client',
    TOKEN_INVALID_GRANT: 'token-invalid-grant',
    TOKEN_UNAUTHORIZED_CLIENT: 'token-unauthorized-client',
    TOKEN_GRANT_TYPE: 'token-grant-type',
    RECONNECT: 'token-rejected',
    TOKEN_RESPONSE: 'token-response',
    TOKEN_STORAGE: 'token-storage',
    RESET_DISABLED: 'reset-disabled',
    RESET_UNCONFIRMED: 'reset-unconfirmed',
    CONNECTIONS: 'connections-response',
    IDENTIFIER: 'connections-identifier',
    XERO_HTTP: 'provider-http',
    NETWORK: 'provider-network',
    RESPONSE: 'provider-response',
    RESPONSE_LIMIT: 'provider-response-limit',
    CONNECTION_CHANGED: 'connection-changed',
  };
  if (!(error instanceof XpmProblem) || !Object.hasOwn(outcomes, error.code)) return 'internal';
  return outcomes[error.code];
}

/** Mounted after Access identity and mutation-CSRF checks. Never mounts in the proof allowlist. */
export function xpmRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: { actor: User } }>();
  app.use('*', async (context, next) => {
    if (context.get('actor').role !== 'admin')
      return context.json({ error: 'Administrator access is required.' }, 403);
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof XpmProblem) {
      if (error.retryAfterSeconds) context.header('Retry-After', String(error.retryAfterSeconds));
      return context.json({ error: error.message, code: error.code }, error.status as 400);
    }
    return context.json(
      {
        error: 'The Practice Manager connection request could not be completed.',
        code: 'INTERNAL',
      },
      500,
    );
  });
  app.get('/status', async (context) =>
    context.json(await status(context.env, context.get('actor'))),
  );
  app.post('/oauth/start', async (context) => {
    const catalogueOnly = context.env.XPM_CATALOGUE_ONLY === 'true';
    const confirmation = z
      .object({
        permissionsConfirmed: z.literal(true),
        catalogueOnly: z.literal(true).optional(),
        resetConsent: z.literal(true).optional(),
      })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (
      !confirmation.success ||
      catalogueOnly !== (confirmation.data.catalogueOnly === true) ||
      (catalogueOnly && confirmation.data.resetConsent)
    )
      return context.json(
        {
          error: catalogueOnly
            ? 'Confirm read access to clients and jobs.'
            : 'Confirm the client, job, staff and reviewed-time permissions.',
        },
        400,
      );
    return context.json(
      await beginConnection(
        context.env,
        context.get('actor'),
        new URL(context.req.url).origin,
        Date.now(),
        confirmation.data.resetConsent === true,
      ),
    );
  });
  app.get('/oauth/callback', async (context) => {
    context.header('Referrer-Policy', 'no-referrer');
    const landing = '/?setup=xpm-runtime';
    try {
      await finishConnection(context.env, context.get('actor'), new URL(context.req.url));
      return context.redirect(landing, 303);
    } catch (error) {
      if (error instanceof XpmProblem && error.code === 'RESET_COMPLETE')
        return context.redirect(`${landing}&xpm_reset=complete`, 303);
      const outcome = runtimeCallbackOutcome(error);
      return context.redirect(`${landing}&xpm_error=${outcome}`, 303);
    }
  });
  app.post('/practice', async (context) => {
    const parsed = z
      .object({
        pendingId: z.string().uuid(),
        tenantId: z.string().uuid(),
        confirmation: z.string().uuid(),
      })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!parsed.success)
      return context.json({ error: 'Select and confirm the exact practice UUID.' }, 400);
    return context.json(await selectPractice(context.env, context.get('actor'), parsed.data));
  });
  app.post('/disconnect', async (context) => {
    const parsed = z
      .object({ confirmation: z.literal(true) })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!parsed.success)
      return context.json({ error: 'Confirm removal of the runtime connection.' }, 400);
    return context.json(await disconnect(context.env, context.get('actor')));
  });
  return app;
}
