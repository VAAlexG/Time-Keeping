import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PracticeSettings } from '../src/App';
import type { Catalog } from '../src/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { D1TimeStore } from '../server/d1-store';
import { latestFridayCutoff } from '../server/time';
import { encrypt } from '../server/xero/crypto';
import { XPM_SCOPES } from '../server/xpm/types';
import worker, {
  createApp,
  runScheduledXeroProjects,
  runScheduledXeroCatalogue,
} from '../worker/index';
import type { Env } from '../worker/env';

const ORIGIN = 'https://timekeeper.example.test';
const ADMIN = 'admin@example.test';
const EMPLOYEE = 'employee@example.test';
const KEY = btoa('01234567890123456789012345678901'); // Synthetic fixture only.
const identity = async (request: Request) => {
  const email = request.headers.get('X-Test-Email') ?? ADMIN;
  return { subject: email, email, displayName: email.split('@')[0] };
};
const app = createApp(identity);
function bindings(extra: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    ASSETS: { fetch: async () => new Response('synthetic asset') } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: 'https://example.cloudflareaccess.com',
    ACCESS_AUD: 'synthetic-audience',
    ALLOWED_EMAIL_DOMAIN: 'example.test',
    ADMIN_EMAILS: ADMIN,
    REPORT_VIEWER_EMAILS: ADMIN,
    RESEND_API_KEY: '',
    EMAIL_FROM: 'fixture@example.test',
    WEEKLY_REPORT_RECIPIENT: '',
    REPORT_TEST_RECIPIENT: '',
    XERO_ENABLED: 'false',
    XPM_ENABLED: 'true',
    XPM_CATALOGUE_ENABLED: 'true',
    XPM_TIME_ENABLED: 'true',
    XPM_CLIENT_ID: 'synthetic-client',
    XPM_CLIENT_SECRET: 'synthetic-secret',
    XPM_REDIRECT_URI: `${ORIGIN}/api/xpm/oauth/callback`,
    XPM_TOKEN_KEY: KEY,
    ...extra,
  };
}
async function signIn(config: Env, email = ADMIN) {
  const response = await app.fetch(
    new Request(`${ORIGIN}/api/session`, { headers: { 'X-Test-Email': email } }),
    config,
  );
  expect(response.status).toBe(200);
  const result = (await response.json()) as { csrfToken: string; user: { id: string } };
  return {
    email,
    csrf: result.csrfToken,
    userId: result.user.id,
    cookie: response.headers.get('Set-Cookie')!.split(';')[0],
  };
}
type Session = Awaited<ReturnType<typeof signIn>>;
function call(config: Env, session: Session, path: string, body?: unknown, method = 'POST') {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: body === undefined ? 'GET' : method,
      headers: {
        'X-Test-Email': session.email,
        Cookie: session.cookie,
        'X-CSRF-Token': session.csrf,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    config,
  );
}
async function good<T>(
  config: Env,
  session: Session,
  path: string,
  body?: unknown,
  method = 'POST',
): Promise<T> {
  const response = await call(config, session, path, body, method);
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBeGreaterThanOrEqual(200);
  expect(response.status, JSON.stringify(result)).toBeLessThan(300);
  return result as T;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function fixture() {
  const ids = Object.fromEntries(
    [
      'tenant',
      'connection',
      'client',
      'job',
      'legacyClient',
      'legacyJob',
      'remoteClient',
      'remoteJob',
      'staff',
      'task',
      'genericTask',
      'remoteTime',
    ].map((key) => [key, crypto.randomUUID()]),
  ) as Record<
    | 'tenant'
    | 'connection'
    | 'client'
    | 'job'
    | 'legacyClient'
    | 'legacyJob'
    | 'remoteClient'
    | 'remoteJob'
    | 'staff'
    | 'task'
    | 'genericTask'
    | 'remoteTime',
    string
  >;
  const config = bindings();
  const session = await signIn(config);
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE xpm_catalogue_control SET source='legacy',tenant_id=NULL,generation=0,active_run_id=NULL,collection_run_id=NULL,promotion_run_id=NULL WHERE id=1",
  ).run();
  const tokens = await encrypt(
    {
      access_token: 'synthetic-access',
      refresh_token: 'synthetic-refresh',
      scope: XPM_SCOPES.join(' '),
      scopeEvidence: 'token_response',
    },
    KEY,
    `timekeeper:xpm:tenant:${ids.tenant}:v1`,
  );
  await env.DB.prepare(
    `UPDATE xpm_connection SET tenant_id=?,connection_id=?,connected=1,reconnect_required=0,
    encrypted_tokens=?,scopes_json=?,expires_at=?,connection_revision=1,token_revision=1,throttle_until=0 WHERE id=1`,
  )
    .bind(ids.tenant, ids.connection, tokens, JSON.stringify(XPM_SCOPES), now + 3600000)
    .run();
  for (const [clientId, jobId, label] of [
    [ids.client, ids.job, 'Existing matched'],
    [ids.legacyClient, ids.legacyJob, 'Historical unmatched'],
  ]) {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at) VALUES(?,?,'fyi',?,1,?,?,?)",
      ).bind(clientId, `fyi:${clientId}`, `${label} client`, now, now, now),
      env.DB.prepare(
        "INSERT INTO jobs(id,external_id,client_id,source,name,active,default_billable,created_at,updated_at,synced_at) VALUES(?,?,?,'fyi',?,1,1,?,?,?)",
      ).bind(jobId, `fyi:${jobId}`, clientId, `${label} job`, now, now, now),
    ]);
  }
  let sentPayload: {
    job: string;
    taskUuid: string;
    staffUuid: string;
    date: string;
    minutes: number;
    note: string;
  } | null = null;
  const remoteTime = () => {
    if (!sentPayload) throw new Error('Fixture received readback before create');
    const date = sentPayload.date;
    return {
      status: 'OK',
      time: {
        uuid: ids.remoteTime,
        job: { id: 'J000123' },
        task: { uuid: ids.task },
        staff: { uuid: ids.staff },
        date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00`,
        minutes: sentPayload.minutes,
        note: sentPayload.note,
        billable: true,
        invoiceTaskUuid: '',
      },
    };
  };
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.xero.com');
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('manual');
    if (url.pathname === '/connections')
      return Response.json([
        {
          id: ids.connection,
          tenantId: ids.tenant,
          tenantName: 'Synthetic practice',
          tenantType: 'PRACTICEMANAGER',
        },
      ]);
    expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(ids.tenant);
    if (url.pathname.endsWith('client.api/paged-list'))
      return Response.json({
        status: 'OK',
        clients: [
          {
            uuid: ids.remoteClient,
            name: 'Current XPM client',
            clientCode: 'C123',
            exportCode: '',
            isArchived: 'No',
            isDeleted: 'No',
          },
        ],
        pagination: {
          links: {
            first: 'https://api.xero.com/practicemanager/3.1/client.api/paged-list?pageSize=200',
          },
        },
      });
    if (url.pathname.endsWith('job.api/current'))
      return Response.json({
        status: 'OK',
        jobs: [
          {
            uuid: ids.remoteJob,
            id: 'J000123',
            name: 'Current XPM job',
            state: 'In progress',
            client: { uuid: ids.remoteClient, name: 'Current XPM client' },
          },
        ],
      });
    if (url.pathname.endsWith('staff.api/list'))
      return Response.json({
        status: 'OK',
        staffList: [{ uuid: ids.staff, name: 'Synthetic admin', email: ADMIN }],
      });
    if (url.pathname.endsWith('job.api/get/J000123'))
      return Response.json({
        status: 'OK',
        job: {
          id: 'J000123',
          uuid: ids.remoteJob,
          name: 'Current XPM job',
          client: { uuid: ids.remoteClient },
          tasks: [
            {
              uuid: ids.task,
              taskUuid: ids.genericTask,
              name: 'Accounts task',
              billable: true,
              completed: false,
            },
          ],
        },
      });
    if (url.pathname.endsWith('time.api/add')) {
      expect(init?.method).toBe('POST');
      sentPayload = JSON.parse(String(init?.body));
      return Response.json(remoteTime());
    }
    if (url.pathname.endsWith(`time.api/get/${ids.remoteTime}`)) return Response.json(remoteTime());
    throw new Error('Unexpected fixture request');
  });
  vi.stubGlobal('fetch', fetcher);
  async function promote() {
    const staged = await good<{ id: string; reviewRevision: number }>(
      config,
      session,
      '/api/xpm-catalogue/stage',
      { tenantId: ids.tenant, expectedConnectionRevision: 1, expectedGeneration: 0 },
    );
    const saved = await good<{ reviewRevision: number }>(
      config,
      session,
      `/api/xpm-catalogue/runs/${staged.id}/mappings`,
      {
        expectedReviewRevision: staged.reviewRevision,
        mappings: [
          { kind: 'client', xpmUuid: ids.remoteClient, action: 'link', localId: ids.client },
          { kind: 'job', xpmUuid: ids.remoteJob, action: 'link', localId: ids.job },
        ],
      },
      'PUT',
    );
    const preview = await good<{ previewHash: string; confirmation: string }>(
      config,
      session,
      `/api/xpm-catalogue/runs/${staged.id}/preview`,
      { expectedReviewRevision: saved.reviewRevision },
    );
    return good(config, session, `/api/xpm-catalogue/runs/${staged.id}/promote`, {
      previewHash: preview.previewHash,
      confirmation: preview.confirmation,
    });
  }
  return { config, session, ids, now, fetcher, promote };
}

describe('mounted runtime boundaries', () => {
  it('retires manual and nightly catalogue sync even with old credentials and keeps historical settings usable', async () => {
    const f = await fixture();
    const config = {
      ...f.config,
      FYI_ACCESS_ID: 'synthetic-fyi-id',
      FYI_ACCESS_SECRET: 'synthetic-fyi-secret',
    };
    const employee = await signIn(config, EMPLOYEE);
    const path = '/api/admin/fyi-sync';
    expect((await call(config, employee, path, {})).status).toBe(403);
    expect((await call(config, { ...f.session, csrf: '' }, path, {})).status).toBe(403);
    expect((await call(config, f.session, path, {})).status).toBe(410);
    expect((await call(config, employee, '/api/admin/catalog-import', {})).status).toBe(403);
    const context = createExecutionContext();
    worker.scheduled(
      createScheduledController({ cron: '15 16 * * *', scheduledTime: new Date(f.now) }),
      config,
      context,
    );
    await waitOnExecutionContext(context);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM sync_runs WHERE source='fyi'").first('n'),
    ).toBe(0);
    const data = await good<Catalog>(config, f.session, '/api/admin/practice');
    expect(data.source).toBe('legacy');
    expect(data).not.toHaveProperty('fyiConfigured');
    expect(data).not.toHaveProperty('latestSync');
    expect(data.jobs).toContainEqual(
      expect.objectContaining({ id: f.ids.legacyJob, source: 'fyi', active: true }),
    );
    for (const source of ['legacy', 'xpm'] as const) {
      const html = renderToStaticMarkup(
        createElement(PracticeSettings, {
          csrf: f.session.csrf,
          data: { ...data, source },
          exceptions: [],
          load: async () => {},
        }),
      );
      expect(html).not.toMatch(/FYI|Import CSV|type="file"|Read-only master data|Never synced/i);
      expect(html).toContain('Internal activities');
      expect(html).toContain('Needs attention');
      expect(html).toContain('Billable settings');
      expect(html).toContain('Historical unmatched job');
      expect(html.includes('Practice Manager catalogue')).toBe(source === 'xpm');
    }
  });

  it('binds acknowledgement to the runtime grant and blocks all time routes on a catalogue-only connection', async () => {
    const config = bindings({ XPM_CATALOGUE_ONLY: 'true', XPM_TIME_ENABLED: 'false' });
    const admin = await signIn(config);
    const permissions = { permissionsConfirmed: true, catalogueOnly: true };
    const path = '/api/xpm/oauth/start';
    expect((await call(config, admin, path, { permissionsConfirmed: true })).status).toBe(400);
    expect((await call(bindings(), admin, path, permissions)).status).toBe(400);
    const result = await good<{ authorisationUrl: string }>(config, admin, path, permissions);
    expect(new URL(result.authorisationUrl).searchParams.get('scope')).toBe(
      'openid profile email offline_access practicemanager.client.read practicemanager.job.read',
    );
    for (const XPM_TIME_ENABLED of ['false', 'true']) {
      const profile = { ...config, XPM_TIME_ENABLED };
      expect(await good(profile, admin, '/api/xpm-time/setup')).toMatchObject({
        enabled: false,
        localUsers: [],
        localJobs: [],
      });
      expect((await call(profile, admin, '/api/xpm-time/staff')).status).toBe(503);
      expect((await call(profile, admin, '/api/xpm-time/deliveries/abc/send', {})).status).toBe(
        503,
      );
    }
  });

  it('requires admin, CSRF and explicit broader-consent acknowledgement, and remains denied by proof mode', async () => {
    const config = bindings({
      XPM_ENABLED: 'false',
      XPM_CATALOGUE_ENABLED: 'false',
      XPM_TIME_ENABLED: 'false',
    });
    const admin = await signIn(config),
      employee = await signIn(config, EMPLOYEE);
    const fetcher = vi.fn(() => {
      throw new Error('Network forbidden in boundary test');
    });
    vi.stubGlobal('fetch', fetcher);
    for (const path of ['/api/xpm/status', '/api/xpm-catalogue/status', '/api/xpm-time/setup']) {
      expect((await good<{ enabled: boolean }>(config, admin, path)).enabled).toBe(false);
      expect((await call(config, employee, path)).status).toBe(403);
    }
    expect(
      (
        await call(config, { ...admin, csrf: '' }, '/api/xpm/oauth/start', {
          permissionsConfirmed: true,
        })
      ).status,
    ).toBe(403);
    expect((await call(bindings(), admin, '/api/xpm/oauth/start', {})).status).toBe(400);
    const proof = createApp(identity, { xpmReadOnly: true });
    for (const path of ['/api/xpm/status', '/api/xpm-catalogue/status', '/api/xpm-time/setup']) {
      const response = await proof.fetch(new Request(`${ORIGIN}${path}`), bindings());
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'TEST_ROUTE_DISABLED' });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('switches normal selectors, blocks old imports before fetch, and preserves unchanged historical classification', async () => {
    const f = await fixture();
    const start = new Date(latestFridayCutoff(new Date()).getTime() + 60000);
    const end = new Date(start.getTime() + 120000);
    const prior = await new D1TimeStore(env.DB).createEntry(f.session.userId, {
      workType: 'client',
      clientId: f.ids.legacyClient,
      jobId: f.ids.legacyJob,
      billable: true,
      notes: 'historical note',
      startAt: start,
      endAt: end,
    });
    await f.promote();
    const catalog = await good<{
      source: string;
      clients: { id: string; name: string }[];
      jobs: { id: string }[];
    }>(f.config, f.session, '/api/catalog');
    expect(catalog.source).toBe('xpm');
    expect(catalog.clients.map((row) => row.id)).toEqual([f.ids.client]);
    expect(catalog.jobs.map((row) => row.id)).toEqual([f.ids.job]);
    const dashboard = await good<{ catalog: typeof catalog }>(
      f.config,
      f.session,
      '/api/dashboard',
    );
    expect(dashboard.catalog).toMatchObject(catalog);
    expect(
      await env.DB.prepare('SELECT source,external_id,active FROM clients WHERE id=?')
        .bind(f.ids.legacyClient)
        .first(),
    ).toEqual({ source: 'fyi', external_id: `fyi:${f.ids.legacyClient}`, active: 1 });
    const oldWork = {
      workType: 'client',
      clientId: f.ids.legacyClient,
      jobId: f.ids.legacyJob,
      billable: true,
      startLocal: start.toISOString(),
      endLocal: end.toISOString(),
    };
    const rejected = await call(f.config, f.session, '/api/entries', oldWork);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: 'CATALOGUE_SELECTION' });
    const edited = await good<{ entry: { clientName: string; jobName: string; notes: string } }>(
      f.config,
      f.session,
      `/api/entries/${prior.id}`,
      { ...oldWork, internalNote: 'edited note only', expectedRevision: prior.revision },
      'PUT',
    );
    expect(edited.entry).toMatchObject({
      clientName: 'Historical unmatched client',
      jobName: 'Historical unmatched job',
      notes: 'edited note only',
    });
    f.fetcher.mockClear();
    expect((await call(f.config, f.session, '/api/admin/fyi-sync', {})).status).toBe(410);
    expect((await call(f.config, f.session, '/api/admin/catalog-import', {})).status).toBe(409);
    expect(
      (await call(f.config, f.session, `/api/projects/review/${prior.id}/approve`, {})).status,
    ).toBe(409);
    expect((await call(f.config, f.session, '/api/projects/outbox/process', {})).status).toBe(409);
    expect(await runScheduledXeroProjects({ ...f.config, XERO_ENABLED: 'true' })).toEqual({
      skipped: true,
      reason: 'xpm_source',
    });
    expect(await runScheduledXeroCatalogue({ ...f.config, XERO_ENABLED: 'true' })).toEqual({
      skipped: true,
      reason: 'xpm_source',
    });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it('rolls back a new local entry when catalogue rows change between validation and its database batch', async () => {
    const f = await fixture();
    let injected = false;
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            if (!injected) {
              injected = true;
              await env.DB.prepare('UPDATE jobs SET name=? WHERE id=?')
                .bind('Concurrent catalogue update', f.ids.job)
                .run();
            }
            return env.DB.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const start = new Date(latestFridayCutoff(new Date()).getTime() + 60000);
    await expect(
      new D1TimeStore(db).createEntry(f.session.userId, {
        workType: 'client',
        clientId: f.ids.client,
        jobId: f.ids.job,
        billable: true,
        notes: '',
        startAt: start,
        endAt: new Date(start.getTime() + 60000),
      }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE job_id=?')
        .bind(f.ids.job)
        .first(),
    ).toEqual({ n: 0 });
  });

  it('persists discovery backoff and prevents another staff read during the pause', async () => {
    const f = await fixture();
    f.fetcher.mockImplementationOnce(
      async () => new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }),
    );
    const first = await call(f.config, f.session, '/api/xpm-time/staff');
    expect(first.status).toBe(429);
    expect(first.headers.get('Retry-After')).toBe('120');
    const second = await call(f.config, f.session, '/api/xpm-time/staff');
    expect(second.status).toBe(429);
    expect(f.fetcher).toHaveBeenCalledOnce();
    const paused = await env.DB.prepare(
      'SELECT throttle_until FROM xpm_connection WHERE id=1',
    ).first<{ throttle_until: number }>();
    expect(paused!.throttle_until).toBeGreaterThanOrEqual(f.now + 120000);
  });

  it('maps staff and real job tasks, approves locked time and sends only on a separate explicit action', async () => {
    const f = await fixture();
    await f.promote();
    const setup = await good<{
      target: { revision: number; paused: number };
      localJobs: { id: string; jobNumber: string }[];
    }>(f.config, f.session, '/api/xpm-time/setup');
    expect(setup.target.paused).toBe(1);
    expect(setup.localJobs).toContainEqual(
      expect.objectContaining({ id: f.ids.job, jobNumber: 'J000123' }),
    );
    const cutoff = latestFridayCutoff(new Date(f.now)).getTime();
    const started = new Date(cutoff - 3600000);
    const target = await good<{ revision: number; paused: number }>(
      f.config,
      f.session,
      '/api/xpm-time/target',
      {
        expectedRevision: setup.target.revision,
        confirmedTenantId: f.ids.tenant,
        cutoverAt: started.getTime() - 1000,
        timeZone: 'Australia/Brisbane',
        taskInputKind: 'job-task-instance',
        taskReadKind: 'job-task-instance',
        contractEvidenceRef: 'synthetic-live-contract-fixture',
        liveEvidenceConfirmed: true,
      },
    );
    expect(target.paused).toBe(1);
    await good(f.config, f.session, '/api/xpm-time/mappings/staff', {
      localUserId: f.session.userId,
      staffUuid: f.ids.staff,
      expectedRevision: 0,
    });
    await good(f.config, f.session, '/api/xpm-time/mappings/tasks', {
      localJobId: f.ids.job,
      jobTaskUuid: f.ids.task,
      expectedRevision: 0,
    });
    const forged = await call(f.config, f.session, '/api/xpm-time/mappings/tasks', {
      localJobId: f.ids.job,
      jobTaskUuid: f.ids.task,
      jobNumber: 'OTHER',
      expectedRevision: 1,
    });
    expect(forged.status).toBe(400);
    const project = crypto.randomUUID(),
      entry = crypto.randomUUID(),
      period = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO close_periods(id,coverage_from,cutoff_at,kind,status,suppress_delivery,
        entry_count,total_ms,closed_at,created_at,updated_at) VALUES(?,?,?,'scheduled','closed',1,1,90500,?,?,?)`,
      ).bind(period, cutoff - 7 * 86400000, cutoff, f.now, f.now, f.now),
      env.DB.prepare('INSERT INTO projects(id,name,name_key,created_at) VALUES(?,?,?,?)').bind(
        project,
        'Synthetic project',
        project,
        f.now,
      ),
      env.DB.prepare(
        `INSERT INTO time_entries(id,project_id,user_id,work_type,client_id,job_id,notes,client_description,
        start_at,end_at,active_guard,billable,revision,locked_at,close_period_id,segment_root_id,segment_index,created_at,updated_at)
        VALUES(?,?,?,'client',?,?,'PRIVATE INTERNAL FIXTURE','Client-facing work',?,?,NULL,1,1,?,?,?,0,?,?)`,
      ).bind(
        entry,
        project,
        f.session.userId,
        f.ids.client,
        f.ids.job,
        started.getTime(),
        started.getTime() + 90500,
        f.now,
        period,
        entry,
        f.now,
        f.now,
      ),
    ]);
    const preview = await good<{ previewHash: string; payload: { note: string; minutes: number } }>(
      f.config,
      f.session,
      '/api/xpm-time/preview',
      { entryId: entry, jobTaskUuid: f.ids.task },
    );
    expect(preview.payload).toMatchObject({ note: 'Client-facing work', minutes: 2 });
    expect(JSON.stringify(preview)).not.toContain('PRIVATE INTERNAL FIXTURE');
    let approval = await good<{ deliveryId: string; state: string }>(
      f.config,
      f.session,
      '/api/xpm-time/approve',
      { entryId: entry, jobTaskUuid: f.ids.task, previewHash: preview.previewHash },
    );
    expect(approval.state).toBe('queued');
    await env.DB.prepare(
      "UPDATE xpm_time_deliveries SET state='leased',lease_token=?,lease_until=? WHERE id=?",
    )
      .bind(crypto.randomUUID(), Date.now() + 60000, approval.deliveryId)
      .run();
    const correction = {
      workType: 'client',
      clientId: f.ids.client,
      jobId: f.ids.job,
      billable: true,
      startLocal: started.toISOString(),
      endLocal: new Date(started.getTime() + 90500).toISOString(),
      expectedRevision: 1,
      correctionReason: 'Reviewed client description correction',
      clientDescription: 'Corrected client-facing work',
      internalNote: 'Private correction note',
    };
    const blockedCorrection = await call(
      f.config,
      f.session,
      `/api/entries/${entry}/corrections`,
      correction,
    );
    expect(blockedCorrection.status).toBe(409);
    expect(await blockedCorrection.json()).toMatchObject({ code: 'CORRECTION_CONFLICT' });
    expect(
      await env.DB.prepare('SELECT revision FROM time_entries WHERE id=?').bind(entry).first(),
    ).toEqual({ revision: 1 });
    await env.DB.prepare('UPDATE xpm_time_deliveries SET lease_until=? WHERE id=?')
      .bind(Date.now() - 1, approval.deliveryId)
      .run();
    const recovered = await good<{ deliveries: { id: string; state: string; attempts: number }[] }>(
      f.config,
      f.session,
      '/api/xpm-time/setup',
    );
    expect(recovered.deliveries).toContainEqual(
      expect.objectContaining({ id: approval.deliveryId, state: 'blocked', attempts: 0 }),
    );
    await good(f.config, f.session, `/api/xpm-time/deliveries/${approval.deliveryId}/cancel`, {
      reason: 'Review after worker stopped before send',
    });
    approval = await good(f.config, f.session, '/api/xpm-time/approve', {
      entryId: entry,
      jobTaskUuid: f.ids.task,
      previewHash: preview.previewHash,
    });
    const creates = () =>
      f.fetcher.mock.calls.filter(([input]) => String(input).includes('time.api/add'));
    expect(creates()).toHaveLength(0);
    expect(
      (
        await call(f.config, f.session, `/api/xpm-time/deliveries/${approval.deliveryId}/send`, {
          confirmation: approval.deliveryId,
        })
      ).status,
    ).toBe(409);
    await good(f.config, f.session, '/api/xpm-time/pause', {
      expectedRevision: target.revision,
      paused: false,
      acknowledgeContractEvidence: true,
    });
    const sent = await good<{ state: string; remoteTimeUuid: string }>(
      f.config,
      f.session,
      `/api/xpm-time/deliveries/${approval.deliveryId}/send`,
      { confirmation: approval.deliveryId },
    );
    expect(sent).toMatchObject({ state: 'accepted', remoteTimeUuid: f.ids.remoteTime });
    expect(creates()).toHaveLength(1);
    await good(f.config, f.session, `/api/xpm-time/deliveries/${approval.deliveryId}/send`, {
      confirmation: approval.deliveryId,
    });
    expect(creates()).toHaveLength(1);
    const status = await good<{ deliveries: { id: string; attempts: number; state: string }[] }>(
      f.config,
      f.session,
      '/api/xpm-time/setup',
    );
    expect(status.deliveries).toContainEqual(
      expect.objectContaining({ id: approval.deliveryId, attempts: 1, state: 'accepted' }),
    );
    const originalReceipt = await env.DB.prepare(
      'SELECT payload_json,remote_time_uuid FROM xpm_time_deliveries WHERE id=?',
    )
      .bind(approval.deliveryId)
      .first();
    const corrected = await good<{ entryRevision: number }>(
      f.config,
      f.session,
      `/api/entries/${entry}/corrections`,
      correction,
    );
    expect(corrected.entryRevision).toBe(2);
    expect(
      await env.DB.prepare(
        'SELECT state,attempts,source_revision,source_drift,payload_json,remote_time_uuid FROM xpm_time_deliveries WHERE id=?',
      )
        .bind(approval.deliveryId)
        .first(),
    ).toEqual({
      ...originalReceipt,
      state: 'accepted',
      attempts: 1,
      source_revision: 1,
      source_drift: 1,
    });
    expect(creates()).toHaveLength(1);
  });
});
