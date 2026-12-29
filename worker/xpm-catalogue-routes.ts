import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { User } from '../server/types';
import { XpmProblem } from '../server/xpm/types';
import type { CatalogueEnv } from '../server/xpm-catalogue/runtime-types';
import {
  catalogueItems,
  catalogueRun,
  catalogueStatus,
  localCatalogueItems,
  previewCatalogue,
  promoteCatalogue,
  saveCatalogueMappings,
  stageCatalogue,
} from '../server/xpm-catalogue/runtime';
import {
  catalogueReconciliation,
  linkClientsForReports,
  reconcileCatalogue,
} from '../server/xpm-catalogue/reconciliation';
import { validCsrf } from './csrf';

/** Mount at /api/xpm-catalogue below verified Access/session identity. Not mounted by this module. */
export function xpmCatalogueRoutes(options: { fetcher?: typeof fetch; clock?: () => number } = {}) {
  const app = new Hono<{ Bindings: CatalogueEnv; Variables: { actor: User } }>();
  const clock = options.clock ?? Date.now;
  app.use('*', async (context, next) => {
    if (context.get('actor')?.role !== 'admin')
      return context.json({ error: 'Administrator access is required.' }, 403);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(context.req.method) && !validCsrf(context))
      return context.json({ error: 'Refresh the session before changing the catalogue.' }, 403);
    await next();
  });
  app.use('*', bodyLimit({ maxSize: 64 * 1024 }));
  app.onError((error, context) => {
    if (error instanceof XpmProblem) {
      if (error.retryAfterSeconds) context.header('Retry-After', String(error.retryAfterSeconds));
      context.status(error.status as 400);
      return context.json({ error: error.message, code: error.code });
    }
    return context.json(
      { error: 'The catalogue request could not be completed.', code: 'INTERNAL' },
      500,
    );
  });
  const revision = z.number().int().nonnegative();
  // Match the catalogue collector for provider identifiers only.
  const xpmId = z.guid();
  const paging = z
    .object({
      kind: z.enum(['client', 'job']),
      after: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .strict();
  const stagedPaging = paging.extend({ after: xpmId.optional() });
  const body = async (context: { req: { json: () => Promise<unknown> } }) =>
    context.req.json().catch(() => null);
  app.get('/status', async (c) => c.json(await catalogueStatus(c.env, c.get('actor'), c.req.url)));
  app.post('/stage', async (c) => {
    const parsed = z
      .object({
        tenantId: z.string().uuid(),
        expectedConnectionRevision: revision,
        expectedGeneration: revision,
      })
      .strict()
      .safeParse(await body(c));
    if (!parsed.success)
      return c.json(
        { error: 'Confirm the current practice, connection and catalogue generation.' },
        400,
      );
    return c.json(
      await stageCatalogue(c.env, c.get('actor'), parsed.data, options.fetcher, clock),
      201,
    );
  });
  app.get('/runs/:id', async (c) =>
    c.json(await catalogueRun(c.env, c.get('actor'), c.req.param('id'))),
  );
  app.get('/runs/:id/items', async (c) => {
    const parsed = stagedPaging.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'Choose a valid catalogue page.' }, 400);
    return c.json(await catalogueItems(c.env, c.get('actor'), c.req.param('id'), parsed.data));
  });
  app.get('/local', async (c) => {
    const parsed = paging
      .extend({ search: z.string().max(240).optional(), clientId: z.string().uuid().optional() })
      .safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'Choose a valid local catalogue page.' }, 400);
    return c.json(await localCatalogueItems(c.env, c.get('actor'), parsed.data));
  });
  app.get('/runs/:id/reconciliation', async (c) =>
    c.json(await catalogueReconciliation(c.env, c.get('actor'), c.req.param('id'), clock())),
  );
  const selection = z.strictObject({
    planHash: z.string().regex(/^[a-f0-9]{64}$/),
    expectedReviewRevision: revision,
    expectedLocalRevision: revision,
    xpmUuids: z.array(xpmId).min(1).max(200),
  });
  app.post('/runs/:id/link-clients', async (c) => {
    const parsed = selection.safeParse(await body(c));
    if (!parsed.success) return c.json({ error: 'Select up to 200 current client matches.' }, 400);
    return c.json(
      await linkClientsForReports(
        c.env,
        c.get('actor'),
        c.req.url,
        c.req.param('id'),
        parsed.data,
        clock(),
      ),
    );
  });
  app.post('/runs/:id/reconcile', async (c) => {
    const parsed = selection
      .extend({
        kind: z.enum(['client', 'job']),
        action: z.enum(['link', 'create']),
      })
      .safeParse(await body(c));
    if (!parsed.success)
      return c.json(
        { error: 'Approve up to 200 selected records from the current reconciliation.' },
        400,
      );
    return c.json(
      await reconcileCatalogue(c.env, c.get('actor'), c.req.param('id'), parsed.data, clock()),
    );
  });
  app.put('/runs/:id/mappings', async (c) => {
    const common = { kind: z.enum(['client', 'job']), xpmUuid: xpmId };
    const mapping = z.discriminatedUnion('action', [
      z.object({ ...common, action: z.literal('link'), localId: z.string().uuid() }).strict(),
      z.object({ ...common, action: z.literal('create') }).strict(),
    ]);
    const parsed = z
      .object({ expectedReviewRevision: revision, mappings: z.array(mapping).min(1).max(200) })
      .strict()
      .safeParse(await body(c));
    if (!parsed.success)
      return c.json({ error: 'Choose explicit mappings for up to 200 staged records.' }, 400);
    return c.json(
      await saveCatalogueMappings(c.env, c.get('actor'), c.req.param('id'), parsed.data, clock()),
    );
  });
  app.post('/runs/:id/preview', async (c) => {
    const parsed = z
      .object({
        expectedReviewRevision: revision,
        deferredClientUuids: z.array(xpmId).min(1).max(200).optional(),
      })
      .strict()
      .safeParse(await body(c));
    if (!parsed.success) return c.json({ error: 'Use the current mapping review revision.' }, 400);
    return c.json(
      await previewCatalogue(
        c.env,
        c.get('actor'),
        c.req.param('id'),
        parsed.data,
        clock(),
        c.req.url,
      ),
    );
  });
  app.post('/runs/:id/promote', async (c) => {
    const parsed = z
      .object({
        previewHash: z.string().regex(/^[a-f0-9]{64}$/),
        confirmation: z.string().max(120),
      })
      .strict()
      .safeParse(await body(c));
    if (!parsed.success) return c.json({ error: 'Confirm the current promotion preview.' }, 400);
    return c.json(
      await promoteCatalogue(
        c.env,
        c.get('actor'),
        c.req.param('id'),
        parsed.data,
        clock(),
        c.req.url,
      ),
    );
  });
  return app;
}
