import { Hono } from 'hono';
import { z } from 'zod';
import type { User } from '../server/types';
import {
  beginConnection,
  disconnect,
  finishConnection,
  selectPractice,
  status,
} from '../server/xpm-read/oauth';
import { runReadProof } from '../server/xpm-read/proof';
import { XpmReadProblem } from '../server/xpm-read/types';
import type { Env } from './env';

/** Mounted below the application's Access/identity and mutation-CSRF middleware. */
export function xpmReadRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: { actor: User } }>();
  app.use('*', async (context, next) => {
    if (context.get('actor').role !== 'admin')
      return context.json({ error: 'Administrator access is required.' }, 403);
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof XpmReadProblem) {
      if (error.retryAfterSeconds) context.header('Retry-After', String(error.retryAfterSeconds));
      context.status(error.status as 400);
      return context.json({ error: error.message, code: error.code });
    }
    // Provider bodies, tokens and request headers must not enter logs or responses.
    return context.json(
      { error: 'The XPM read-proof request could not be completed.', code: 'INTERNAL' },
      500,
    );
  });
  app.get('/status', async (context) =>
    context.json(await status(context.env, context.get('actor'))),
  );
  app.post('/oauth/start', async (context) =>
    context.json(
      await beginConnection(context.env, context.get('actor'), new URL(context.req.url).origin),
    ),
  );
  app.get('/oauth/callback', async (context) => {
    context.header('Referrer-Policy', 'no-referrer');
    const landing = '/?setup=xpm-read';
    try {
      await finishConnection(context.env, context.get('actor'), new URL(context.req.url));
      return context.redirect(landing, 303);
    } catch (error) {
      // Only fixed, non-sensitive outcomes may reach the browser URL. Never copy
      // provider descriptions, authorisation codes, state or exception messages.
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
      };
      const outcome =
        error instanceof XpmReadProblem ? (outcomes[error.code] ?? 'failed') : 'failed';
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
      return context.json(
        { error: 'Select and confirm the exact practice UUID from the pending authorisation.' },
        400,
      );
    return context.json(await selectPractice(context.env, context.get('actor'), parsed.data));
  });
  app.post('/proof', async (context) => {
    const parsed = z
      .object({ tenantId: z.string().uuid(), expectedRevision: z.number().int().nonnegative() })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!parsed.success)
      return context.json({ error: 'Confirm the current practice and connection revision.' }, 400);
    return context.json(await runReadProof(context.env, context.get('actor'), parsed.data));
  });
  app.post('/disconnect', async (context) => {
    const parsed = z
      .object({ confirmation: z.literal(true) })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!parsed.success)
      return context.json({ error: 'Confirm removal of the local XPM credentials.' }, 400);
    return context.json(await disconnect(context.env, context.get('actor')));
  });
  return app;
}
