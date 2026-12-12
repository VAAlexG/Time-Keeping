import { Hono } from 'hono';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { D1TimeStore } from '../server/d1-store';
import type { User } from '../server/types';
import { accessToken } from '../server/xpm/oauth';
import { XpmProblem } from '../server/xpm/types';
import { quarantineExpiredDeliveries } from '../server/xpm-time/delivery';
import {
  approveDelivery,
  cancelUnsent,
  configureTarget,
  dispatchDelivery,
  listStaff,
  previewDelivery,
  readJobTasks,
  reconcileDelivery,
  recordProviderPause,
  requireEnabled,
  reviewStaffMapping,
  reviewTaskMapping,
  setTimePaused,
  timeStatus,
  XpmTimeProblem,
  type TimeAuth,
} from '../server/xpm-time/index';
import type { Env } from './env';

const uuid = z.string().uuid();
const revision = z.number().int().nonnegative();
const taskKind = z.enum(['job-task-instance', 'generic-task']);
const previewInput = z.object({ entryId: uuid, jobTaskUuid: uuid }).strict();
async function runtimeAuth(env: Env): Promise<TimeAuth> {
  // accessToken authenticates tenant-bound storage and the explicit runtime grant.
  const auth = await accessToken(env);
  return { ...auth, tenantType: 'PRACTICEMANAGER' };
}
async function refreshedStatus(env: Env, actor: User) {
  // A vanished worker leaves durable uncertainty. Status recovery never issues a provider request.
  if (env.XPM_TIME_ENABLED === 'true') await quarantineExpiredDeliveries(env);
  return timeStatus(env, actor);
}
async function discover<T>(env: Env, read: (auth: TimeAuth) => Promise<T>): Promise<T> {
  const auth = await runtimeAuth(env);
  try {
    return await read(auth);
  } catch (error) {
    await recordProviderPause(env, auth, error);
    throw error;
  }
}
async function mappedJob(env: Env, localJobId: string, tenantId: string) {
  const row = await env.DB.prepare(
    `SELECT l.job_uuid,l.job_number,l.client_uuid
    FROM xpm_catalogue_job_links l JOIN xpm_catalogue_control c
      ON c.id=1 AND c.source='xpm' AND c.tenant_id=l.tenant_id AND c.active_run_id=l.last_seen_run_id
    JOIN jobs j ON j.id=l.job_id AND j.active=1
    WHERE l.tenant_id=? AND l.job_id=?`,
  )
    .bind(tenantId, localJobId)
    .first<{
      job_uuid: string;
      job_number: string;
      client_uuid: string;
    }>();
  if (!row)
    throw new XpmTimeProblem(
      'MAPPING',
      'Choose a job from the current reviewed XPM catalogue.',
      409,
    );
  return row;
}

/** Every external time write is an explicit admin POST; this router is never scheduled. */
export function xpmTimeRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: { actor: User } }>();
  app.use('*', async (context, next) => {
    if (context.get('actor').role !== 'admin')
      return context.json({ error: 'Administrator review is required.', code: 'FORBIDDEN' }, 403);
    if (!['/status', '/setup'].includes(context.req.path.replace(/^\/api\/xpm-time/, '')))
      requireEnabled(context.env);
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof XpmTimeProblem || error instanceof XpmProblem) {
      if (error.retryAfterSeconds) context.header('Retry-After', String(error.retryAfterSeconds));
      return context.json(
        {
          error: error.message,
          code: error.code,
          ...(error instanceof XpmTimeProblem ? { writeOutcome: error.writeOutcome } : {}),
        },
        error.status as 400,
      );
    }
    return context.json(
      {
        error:
          'The XPM time operation could not be confirmed. Refresh delivery status before continuing.',
        code: 'INTERNAL',
      },
      500,
    );
  });
  app.get('/status', async (context) =>
    context.json(await refreshedStatus(context.env, context.get('actor'))),
  );
  app.get('/setup', async (context) => {
    const state = await refreshedStatus(context.env, context.get('actor'));
    if (!state.enabled) return context.json({ ...state, localUsers: [], localJobs: [] });
    const [users, jobs] = await Promise.all([
      new D1TimeStore(context.env.DB).listUsers(),
      context.env.DB.prepare(
        `SELECT j.id,j.name,j.client_id AS clientId,c.name AS clientName,l.job_number AS jobNumber
        FROM xpm_catalogue_job_links l JOIN xpm_catalogue_control s
          ON s.id=1 AND s.source='xpm' AND s.tenant_id=l.tenant_id AND s.active_run_id=l.last_seen_run_id
        JOIN jobs j ON j.id=l.job_id AND j.active=1 JOIN clients c ON c.id=j.client_id
        ORDER BY j.name COLLATE NOCASE,j.id LIMIT 5000`,
      ).all(),
    ]);
    return context.json({
      ...state,
      localUsers: users.map((user) => ({ id: user.id, name: user.displayName, email: user.email })),
      localJobs: jobs.results,
    });
  });
  app.get('/staff', async (context) =>
    context.json({ staff: await discover(context.env, (auth) => listStaff(auth)) }),
  );
  app.get('/jobs/:id/tasks', async (context) => {
    const id = uuid.safeParse(context.req.param('id'));
    if (!id.success) return context.json({ error: 'Choose a local job UUID.' }, 400);
    return context.json({
      job: await discover(context.env, async (auth) => {
        const link = await mappedJob(context.env, id.data, auth.tenantId);
        const job = await readJobTasks(auth, link.job_number);
        if (job.uuid !== link.job_uuid || job.clientUuid !== link.client_uuid)
          throw new XpmTimeProblem(
            'MAPPING',
            'The provider job differs from its reviewed catalogue crosswalk.',
            409,
          );
        return job;
      }),
    });
  });
  app.post('/target', async (context) => {
    const input = z
      .object({
        expectedRevision: revision,
        confirmedTenantId: uuid,
        cutoverAt: revision,
        timeZone: z.string().min(1).max(100),
        taskInputKind: taskKind,
        taskReadKind: taskKind,
        contractEvidenceRef: z.string().min(1).max(500),
        liveEvidenceConfirmed: z.literal(true),
      })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!input.success)
      return context.json(
        { error: 'Confirm the reviewed target, date and live contract evidence.' },
        400,
      );
    return context.json(
      await configureTarget(
        context.env,
        context.get('actor'),
        await runtimeAuth(context.env),
        input.data,
      ),
    );
  });
  app.post('/pause', async (context) => {
    const input = z
      .object({
        expectedRevision: revision,
        paused: z.boolean(),
        acknowledgeContractEvidence: z.boolean().optional(),
      })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!input.success)
      return context.json({ error: 'Specify the current target revision and paused state.' }, 400);
    return context.json(await setTimePaused(context.env, context.get('actor'), input.data));
  });
  app.post('/mappings/staff', async (context) => {
    const input = z
      .object({ localUserId: uuid, staffUuid: uuid, expectedRevision: revision })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!input.success)
      return context.json({ error: 'Explicitly choose the local user and XPM staff record.' }, 400);
    return context.json(
      await reviewStaffMapping(
        context.env,
        context.get('actor'),
        await runtimeAuth(context.env),
        input.data,
      ),
    );
  });
  app.post('/mappings/tasks', async (context) => {
    const input = z
      .object({ localJobId: uuid, jobTaskUuid: uuid, expectedRevision: revision })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!input.success)
      return context.json(
        { error: 'Choose a current local job and an XPM job-task instance.' },
        400,
      );
    const auth = await runtimeAuth(context.env);
    const job = await mappedJob(context.env, input.data.localJobId, auth.tenantId);
    return context.json(
      await reviewTaskMapping(context.env, context.get('actor'), auth, {
        ...input.data,
        jobNumber: job.job_number,
      }),
    );
  });
  app.get('/entries', async (context) => {
    const schema = z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    });
    const query = schema.safeParse({
      from: context.req.query('from'),
      to: context.req.query('to'),
    });
    if (!query.success) return context.json({ error: 'Choose a valid date range.' }, 400);
    const from = DateTime.fromISO(query.data.from, { zone: 'Australia/Brisbane' }).startOf('day');
    const to = DateTime.fromISO(query.data.to, { zone: 'Australia/Brisbane' })
      .plus({ days: 1 })
      .startOf('day');
    if (!from.isValid || !to.isValid || to <= from || to.diff(from, 'days').days > 93)
      return context.json({ error: 'Choose up to 93 Brisbane calendar days.' }, 400);
    const rows = await context.env.DB.prepare(
      `SELECT e.id,e.user_id AS userId,u.display_name AS userName,
      e.client_id AS clientId,e.client_name_snapshot AS clientName,e.job_id AS jobId,e.job_name_snapshot AS jobName,
      e.start_at AS startAt,e.end_at AS endAt,e.end_at-e.start_at AS durationMs,e.billable,e.client_description AS clientDescription,
      e.revision,d.state AS deliveryState
      FROM time_entries e JOIN users u ON u.id=e.user_id
      JOIN xpm_catalogue_job_links l ON l.job_id=e.job_id
      JOIN xpm_catalogue_control c ON c.id=1 AND c.source='xpm' AND c.tenant_id=l.tenant_id AND c.active_run_id=l.last_seen_run_id
      LEFT JOIN xpm_time_deliveries d ON d.entry_id=e.id AND d.state<>'cancelled'
      WHERE e.work_type='client' AND e.end_at IS NOT NULL AND e.locked_at IS NOT NULL AND e.start_at>=? AND e.start_at<?
      ORDER BY e.start_at DESC,e.id LIMIT 201`,
    )
      .bind(from.toMillis(), to.toMillis())
      .all();
    return context.json({
      entries: rows.results.slice(0, 200),
      truncated: rows.results.length > 200,
    });
  });
  app.post('/preview', async (context) => {
    const input = previewInput.safeParse(await context.req.json().catch(() => null));
    if (!input.success)
      return context.json({ error: 'Choose a locked time entry and reviewed task mapping.' }, 400);
    return context.json(await previewDelivery(context.env, context.get('actor'), input.data));
  });
  app.post('/approve', async (context) => {
    const input = previewInput
      .extend({ previewHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .safeParse(await context.req.json().catch(() => null));
    if (!input.success)
      return context.json({ error: 'Review the exact time preview before approving.' }, 400);
    return context.json(await approveDelivery(context.env, context.get('actor'), input.data));
  });
  app.post('/deliveries/:id/send', async (context) => {
    const id = uuid.safeParse(context.req.param('id'));
    const input = z
      .object({ confirmation: uuid })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!id.success || !input.success || input.data.confirmation !== id.data)
      return context.json({ error: 'Explicitly confirm this single approved delivery.' }, 400);
    return context.json(
      await dispatchDelivery(context.env, context.get('actor'), { deliveryId: id.data }, () =>
        runtimeAuth(context.env),
      ),
    );
  });
  app.post('/deliveries/:id/reconcile', async (context) => {
    const id = uuid.safeParse(context.req.param('id'));
    const input = z
      .object({ remoteTimeUuid: uuid, reason: z.string().trim().min(5).max(500) })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!id.success || !input.success)
      return context.json(
        { error: 'Supply the existing remote time UUID and a review reason.' },
        400,
      );
    return context.json(
      await reconcileDelivery(
        context.env,
        context.get('actor'),
        { deliveryId: id.data, ...input.data },
        () => runtimeAuth(context.env),
      ),
    );
  });
  app.post('/deliveries/:id/cancel', async (context) => {
    const id = uuid.safeParse(context.req.param('id'));
    const input = z
      .object({ reason: z.string().trim().min(5).max(500) })
      .strict()
      .safeParse(await context.req.json().catch(() => null));
    if (!id.success || !input.success)
      return context.json({ error: 'Supply a reason to cancel this unsent delivery.' }, 400);
    return context.json(
      await cancelUnsent(context.env, context.get('actor'), {
        deliveryId: id.data,
        reason: input.data.reason,
      }),
    );
  });
  return app;
}
