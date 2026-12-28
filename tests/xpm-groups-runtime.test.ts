import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../server/xero/crypto';
import { XPM_SCOPES } from '../server/xpm/types';
import { CLIENT_FIELDS } from '../server/xpm-catalogue/catalogue';
import type { GroupReport } from '../server/xpm-groups/types';
import type { Env } from '../worker/env';
import { createApp } from '../worker/index';

const origin = 'https://timekeeper.example.test';
const admin = 'group-admin@example.test';
const viewer = 'group-viewer@example.test';
const employee = 'group-employee@example.test';
const key = btoa('01234567890123456789012345678901'); // Synthetic fixture only.
const tenantId = '10000000-0000-4000-8000-000000000001';
const connectionId = '20000000-0000-4000-8000-000000000001';
const group = { uuid: '30000000-0000-0000-0000-000000000001', name: 'Synthetic family' };
const member = { uuid: '40000000-0000-0000-0000-000000000001', name: 'Synthetic company' };
const unlinked = { uuid: '40000000-0000-0000-0000-000000000002', name: member.name };
const directory = '/api/xpm-groups';
const reportPath = `${directory}?from=2026-12-01&to=2026-12-16`;
const optionsPath = `${directory}/options`;
const syncPath = `${directory}/sync`;
const requestBody = { expectedConnectionRevision: 7, expectedRevision: 0 };
const sql = (query: string) => env.DB.prepare(query);
const identity = async (request: Request) => {
  const email = request.headers.get('X-Test-Email')!;
  return { email, subject: email, displayName: email };
};
const app = createApp(identity);
const proof = createApp(identity, { xpmReadOnly: true });

function call(
  path: string,
  options: {
    email?: string;
    body?: unknown;
    csrf?: string;
    bindings?: Partial<Env>;
    proofOnly?: boolean;
  } = {},
) {
  const config: Env = {
    DB: env.DB,
    ASSETS: { fetch: async () => new Response('asset') } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: 'https://example.cloudflareaccess.com',
    ACCESS_AUD: 'fixture',
    ALLOWED_EMAIL_DOMAIN: 'example.test',
    ADMIN_EMAILS: admin,
    REPORT_VIEWER_EMAILS: viewer,
    RESEND_API_KEY: '',
    EMAIL_FROM: 'example@example.test',
    WEEKLY_REPORT_RECIPIENT: '',
    REPORT_TEST_RECIPIENT: '',
    XPM_ENABLED: 'true',
    XPM_CATALOGUE_ENABLED: 'true',
    XPM_TIME_ENABLED: 'false',
    XPM_CLIENT_ID: 'synthetic-client',
    XPM_CLIENT_SECRET: 'synthetic-secret',
    XPM_REDIRECT_URI: `${origin}/api/xpm/oauth/callback`,
    XPM_TOKEN_KEY: key,
    ...options.bindings,
  };
  const request = new Request(origin + path, {
    method: options.body === undefined ? 'GET' : 'POST',
    headers: {
      'X-Test-Email': options.email ?? admin,
      Cookie: 'timekeeper.csrf=fixture',
      'X-CSRF-Token': options.csrf ?? 'fixture',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(options.body),
  });
  return (options.proofOnly ? proof : app).fetch(request, config);
}

const sync = (expectedRevision = 0) =>
  call(syncPath, { body: { ...requestBody, expectedRevision } });
async function report(email = admin) {
  const response = await call(reportPath, { email });
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return (await response.json()) as GroupReport;
}
const saved = () => sql('SELECT * FROM xpm_client_groups WHERE id=1').first();
const detail = () =>
  Response.json({ status: 'OK', group: { ...group, clients: [member, unlinked] } });
const activePath = '/practicemanager/3.1/client.api/paged-list';
function activePage(clients: { uuid: string; name: string }[], hasNext = false) {
  const first = `https://api.xero.com${activePath}?pageSize=200`;
  return Response.json({
    status: 'OK',
    clients: clients.map((client) => ({
      ...client,
      clientCode: '',
      exportCode: '',
      isArchived: 'No',
      isDeleted: 'No',
    })),
    pagination: { links: { first, ...(hasNext ? { next: `${first}&pageToken=more` } : {}) } },
  });
}
function provider(
  readDetail: () => Response | Promise<Response> = detail,
  readActive: (token: string | null) => Response = () => activePage([member]),
) {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.xero.com');
    expect(init?.method).toBe('GET');
    if (url.pathname === '/connections')
      return Response.json([
        {
          id: connectionId,
          tenantId,
          tenantType: 'PRACTICEMANAGER',
          tenantName: 'Synthetic practice',
        },
      ]);
    expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(tenantId);
    if (url.pathname.endsWith('/clientgroup.api/list'))
      return Response.json({ status: 'OK', groups: [group] });
    if (url.pathname.endsWith(`/clientgroup.api/get/${group.uuid}`)) return readDetail();
    if (url.pathname === activePath) {
      expect(url.searchParams.get('pageSize')).toBe('200');
      expect(url.searchParams.get('fields')).toBe(CLIENT_FIELDS);
      return readActive(url.searchParams.get('pageToken'));
    }
    throw new Error('Unexpected Xero request');
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

beforeEach(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unmocked request');
    }),
  );
  const tokens = await encrypt(
    {
      access_token: 'synthetic-access',
      refresh_token: 'synthetic-refresh',
      scope: XPM_SCOPES.join(' '),
      scopeEvidence: 'token_response',
    },
    key,
    `timekeeper:xpm:tenant:${tenantId}:v1`,
  );
  await env.DB.batch([
    sql(
      "UPDATE xpm_catalogue_control SET source='legacy', tenant_id=NULL, active_run_id=NULL, generation=0 WHERE id=1",
    ),
    sql('UPDATE xpm_connection SET connected=0 WHERE id=1'),
    sql('DELETE FROM xpm_catalogue_client_links WHERE tenant_id=?').bind(tenantId),
    sql(`UPDATE xpm_connection SET connected=1, tenant_id=?, connection_id=?, encrypted_tokens=?, scopes_json=?,
        expires_at=?,connection_revision=7,token_revision=1,throttle_until=0,reconnect_required=0 WHERE id=1`).bind(
      tenantId,
      connectionId,
      tokens,
      JSON.stringify(XPM_SCOPES),
      Date.now() + 3600000,
    ),
  ]);
});
afterEach(() => vi.unstubAllGlobals());

describe('mounted client group routes', () => {
  it('advertises group reports only for authorised viewers on the enabled runtime', async () => {
    const fetcher = provider();
    for (const email of [admin, viewer, employee]) {
      expect(await (await call('/api/session', { email })).json()).toMatchObject({
        user: { canViewGroups: email !== employee },
      });
    }
    for (const options of [{ proofOnly: true }, { bindings: { XPM_CATALOGUE_ENABLED: 'false' } }])
      expect(await (await call('/api/session', options)).json()).toMatchObject({
        user: { canViewGroups: false },
      });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps sync restricted to admins with CSRF, and reports to admins and report viewers', async () => {
    const fetcher = provider();
    expect((await call(reportPath, { email: employee })).status).toBe(403);
    expect(await report(viewer)).toMatchObject({
      enabled: true,
      connectionRevision: 7,
      revision: 0,
      syncedAt: null,
      groups: [],
    });
    for (const email of [employee, viewer])
      expect((await call(syncPath, { email, body: requestBody })).status).toBe(403);
    expect((await call(syncPath, { body: requestBody, csrf: 'invalid' })).status).toBe(403);
    expect((await call(syncPath, { body: { ...requestBody, groups: [] } })).status).toBe(400);
    expect((await call(`${directory}?from=2026-12-31&to=2026-12-01`)).status).toBe(400);
    for (const path of [reportPath, optionsPath, syncPath]) {
      expect(
        (await call(path, { proofOnly: true, body: path === syncPath ? requestBody : undefined }))
          .status,
      ).toBe(404);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['XPM_ENABLED', 'XPM_CATALOGUE_ENABLED'])(
    'disables collection and hides the snapshot when %s is off',
    async (flag) => {
      const fetcher = provider();
      expect((await sync()).status).toBe(200);
      fetcher.mockClear();
      const bindings = { [flag]: 'false' };
      expect(await (await call(reportPath, { bindings })).json()).toMatchObject({
        enabled: false,
        groups: [],
      });
      expect(await (await call(optionsPath, { bindings, email: employee })).json()).toMatchObject({
        groups: [],
      });
      expect(
        (await call(syncPath, { bindings, body: { ...requestBody, expectedRevision: 1 } })).status,
      ).toBe(503);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('syncs only the group directory and leaves the saved review, source and local records untouched', async () => {
    const run = crypto.randomUUID();
    await env.DB.batch([
      sql(`INSERT INTO xpm_catalogue_runs(id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at)
           VALUES(?,?,?,7,0,'running','admin',1)`).bind(run, tenantId, connectionId),
      sql("INSERT INTO xpm_catalogue_items VALUES(?,'client',?,NULL,?)").bind(
        run,
        member.uuid,
        JSON.stringify(member),
      ),
      sql(
        "UPDATE xpm_catalogue_runs SET state='staged',completed_at=2,snapshot_sha256='hash',client_count=1,review_revision=1 WHERE id=?",
      ).bind(run),
      sql(
        "INSERT INTO xpm_catalogue_decisions VALUES(?,'client',?,'create',?,NULL,'admin',3)",
      ).bind(run, member.uuid, crypto.randomUUID()),
    ]);
    const inventory = async () =>
      (
        await env.DB.batch([
          sql('SELECT * FROM xpm_catalogue_control'),
          sql('SELECT * FROM xpm_catalogue_runs'),
          sql('SELECT * FROM xpm_catalogue_items'),
          sql('SELECT * FROM xpm_catalogue_decisions'),
          sql('SELECT * FROM clients'),
          sql('SELECT * FROM jobs'),
        ])
      ).map((row) => row.results);
    const before = await inventory();
    const fetcher = provider();
    const response = await sync();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(await inventory()).toEqual(before);
    const result = await report(viewer);
    expect(result).toEqual({
      enabled: true,
      staff: [],
      connectionRevision: 7,
      revision: 1,
      syncedAt: expect.any(Number),
      from: '2026-12-01',
      to: '2026-12-16',
      groups: [
        {
          ...group,
          clients: [
            { ...member, active: true, time: null },
            { ...unlinked, active: false, time: null },
          ],
        },
      ],
    });
    expect(await (await call(optionsPath, { email: employee })).json()).toMatchObject({
      groups: [],
    });
    expect(await saved()).toMatchObject({ revision: 1, lease_id: null, lease_until: 0 });
    expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/connections',
      '/practicemanager/3.1/clientgroup.api/list',
      `/practicemanager/3.1/clientgroup.api/get/${group.uuid}`,
      activePath,
    ]);
  });

  it('uses all active client pages and UUIDs even for unlinked group members with identical names', async () => {
    const others = Array.from({ length: 200 }, () => ({
      uuid: crypto.randomUUID(),
      name: member.name,
    }));
    const fetcher = provider(detail, (token) =>
      token === 'more' ? activePage([unlinked]) : activePage(others, true),
    );
    expect((await sync()).status).toBe(200);
    expect((await report()).groups[0].clients).toEqual([
      { ...member, active: false, time: null },
      { ...unlinked, active: true, time: null },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('skips active-client lookup when there are no group members', async () => {
    const fetcher = provider(() =>
      Response.json({ status: 'OK', group: { ...group, clients: [] } }),
    );
    expect((await sync()).status).toBe(200);
    expect((await report()).groups).toEqual([{ ...group, clients: [] }]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('exposes only active linked local IDs in employee options with no unlinked names or time', async () => {
    const fetcher = provider();
    expect((await sync()).status).toBe(200);
    const run = crypto.randomUUID(),
      localId = crypto.randomUUID();
    await env.DB.batch([
      sql(`INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
        VALUES(?,?,'fyi',?,1,1,1,1)`).bind(localId, localId, member.name),
      sql(`INSERT INTO xpm_catalogue_runs(id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at,completed_at,snapshot_sha256)
           VALUES(?,?,?,7,0,'applied','admin',1,2,'hash')`).bind(run, tenantId, connectionId),
      sql("INSERT INTO xpm_catalogue_client_links VALUES(?,?,?,'admin',1,?,1)").bind(
        tenantId,
        member.uuid,
        localId,
        run,
      ),
      sql(
        "UPDATE xpm_catalogue_control SET source='xpm',tenant_id=?,generation=1,active_run_id=? WHERE id=1",
      ).bind(tenantId, run),
    ]);
    const options = await call(optionsPath, { email: employee });
    expect(options.status).toBe(200);
    expect(await options.json()).toEqual({
      generation: 1,
      groups: [{ ...group, clientIds: [localId] }],
    });
    expect((await report()).groups[0].clients).toEqual([
      {
        ...member,
        active: true,
        time: { localId, entryCount: 0, billableMs: 0, nonBillableMs: 0 },
      },
      { ...unlinked, active: false, time: null },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(4);

    // The refreshed active list can change independently of the last promoted catalogue.
    provider(detail, () => activePage([unlinked]));
    expect((await sync(1)).status).toBe(200);
    expect(await (await call(optionsPath, { email: employee })).json()).toMatchObject({
      groups: [],
    });
    expect((await report()).groups[0].clients).toEqual([
      {
        ...member,
        active: false,
        time: { localId, entryCount: 0, billableMs: 0, nonBillableMs: 0 },
      },
      { ...unlinked, active: true, time: null },
    ]);

    const start = Date.parse('2026-12-15T00:00:00Z');
    const adminId = (await sql('SELECT id FROM users WHERE email=?')
      .bind(admin)
      .first<{ id: string }>())!.id;
    const before = await saved();
    await env.DB.batch([
      sql(
        "INSERT INTO projects(id,name,name_key,created_at) VALUES('group-project','Test','test',1)",
      ),
      sql(`INSERT INTO time_entries
        (id,project_id,user_id,client_id,start_at,end_at,work_type,billable,notes,
        created_at,updated_at,segment_root_id,original_start_at,original_end_at)
        VALUES(?1,'group-project',?2,?3,?4,?5,'client',1,'PRIVATE staff notes',1,1,?1,?4,?5)`).bind(
        crypto.randomUUID(),
        adminId,
        localId,
        start,
        start + 60000,
      ),
    ]);
    const { staff } = await report(viewer);
    expect(staff).toEqual([
      {
        name: expect.stringMatching(/^Staff member /),
        staffId: expect.any(String),
        clients: [
          {
            uuid: member.uuid,
            time: { localId, entryCount: 1, billableMs: 60000, nonBillableMs: 0 },
          },
        ],
      },
    ]);
    expect(JSON.stringify(staff)).not.toMatch(/@|PRIVATE/);
    expect(staff![0].staffId).not.toBe(adminId);
    expect((await report()).staff).toEqual(staff);
    expect((await call(reportPath, { email: employee })).status).toBe(403);
    expect(await (await call(optionsPath, { email: employee })).json()).toEqual({
      groups: [],
      generation: null,
    });
    expect(await saved()).toEqual(before);
  });
});

describe('client group snapshot integrity', () => {
  it('rejects a stale connection, an overlapping sync and a repeated revision without extra Xero calls', async () => {
    let concurrentStatus: number | undefined;
    const fetcher = provider(async () => {
      if (concurrentStatus === undefined) {
        concurrentStatus = 0;
        concurrentStatus = (await sync()).status;
      }
      return detail();
    });
    expect(
      (await call(syncPath, { body: { ...requestBody, expectedConnectionRevision: 6 } })).status,
    ).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await sync()).status).toBe(200);
    expect(concurrentStatus).toBe(409);
    const stale = await sync();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'GROUP_CHANGED' });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect((await report()).revision).toBe(1);
  });

  it('retains a complete snapshot after a failed detail and releases its lease', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    const original = await saved();
    const fetcher = provider(() =>
      Response.json({ status: 'ERROR', error: 'PRIVATE provider data' }),
    );
    const failure = await sync(1);
    expect(failure.status).toBe(502);
    expect(await failure.text()).not.toContain('PRIVATE');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await saved()).toEqual(original);
    provider();
    expect((await sync(1)).status).toBe(200);
    expect((await report()).revision).toBe(2);
  });

  it.each([503, 206])(
    'preserves the previous snapshot when a later active-client page returns HTTP %i',
    async (status) => {
      provider();
      expect((await sync()).status).toBe(200);
      const original = await saved();
      const fetcher = provider(detail, (token) =>
        token === 'more'
          ? new Response(status === 206 ? activePage([member]).body : 'PRIVATE provider data', {
              status,
              headers: { 'Content-Type': 'application/json' },
            })
          : activePage([unlinked], true),
      );
      const failure = await sync(1);
      expect(failure.status).toBe(502);
      expect(await failure.text()).not.toContain('PRIVATE');
      expect(fetcher).toHaveBeenCalledTimes(5);
      expect(await saved()).toEqual(original);
    },
  );

  it('preserves a previous directory when a complete result is too large to store', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    const original = await saved();
    provider(() =>
      Response.json({
        status: 'OK',
        group: {
          ...group,
          clients: Array.from({ length: 3000 }, () => ({
            uuid: crypto.randomUUID(),
            name: 'x'.repeat(512),
          })),
        },
      }),
    );
    const response = await sync(1);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: 'GROUP_LIMIT' });
    expect(await saved()).toEqual(original);
  });

  it('expires an unauthorised token without retrying or replacing the previous directory', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    const original = await saved();
    const fetcher = provider(() => new Response(null, { status: 401 }));
    const response = await sync(1);
    expect(response.status).toBe(502);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await sql('SELECT expires_at FROM xpm_connection WHERE id=1').first('expires_at')).toBe(
      0,
    );
    expect(await saved()).toEqual(original);
  });

  it('retires the snapshot before any group reads when the selected practice is revoked', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    const fetcher = provider();
    fetcher.mockResolvedValueOnce(
      Response.json([
        {
          id: crypto.randomUUID(),
          tenantId,
          tenantType: 'PRACTICEMANAGER',
          tenantName: 'Different grant',
        },
      ]),
    );
    const response = await sync(1);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'PRACTICE_REVOKED' });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await report()).toMatchObject({ connectionRevision: null, revision: 0, groups: [] });
    expect(await saved()).toMatchObject({ groups_json: '[]', lease_id: null });
  });

  it('persists a detail rate limit and stops further reads without discarding the prior snapshot', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    const original = await saved();
    const fetcher = provider(
      () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
    );
    const now = Date.now();
    const paused = await sync(1);
    expect(paused.status).toBe(429);
    expect(paused.headers.get('Retry-After')).toBe('120');
    expect(
      await sql('SELECT throttle_until FROM xpm_connection WHERE id=1').first('throttle_until'),
    ).toBeGreaterThanOrEqual(now + 120000);
    expect((await sync(1)).status).toBe(429);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await saved()).toEqual(original);
  });

  it('rejects a late result after another sync takes over the lease, leaving that lease intact', async () => {
    const replacement = crypto.randomUUID();
    provider(async () => {
      await sql('UPDATE xpm_client_groups SET lease_id=?,lease_until=? WHERE id=1')
        .bind(replacement, Date.now() + 60000)
        .run();
      return detail();
    });
    const stale = await sync();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'GROUP_CHANGED' });
    expect(await saved()).toMatchObject({ lease_id: replacement, revision: 0, groups_json: '[]' });
  });

  it('clears membership and rejects in-flight results on disconnect', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    provider(async () => {
      const disconnected = await call('/api/xpm/disconnect', { body: { confirmation: true } });
      expect(disconnected.status).toBe(200);
      return detail();
    });
    expect((await sync(1)).status).toBe(409);
    expect(await saved()).toMatchObject({
      revision: 0,
      groups_json: '[]',
      lease_id: null,
      synced_at: null,
    });
    expect(await report()).toMatchObject({ connectionRevision: null, revision: 0, groups: [] });
  });

  it('retains groups across token rotation but clears them for a new practice grant', async () => {
    provider();
    expect((await sync()).status).toBe(200);
    await sql('UPDATE xpm_connection SET token_revision=token_revision+1 WHERE id=1').run();
    expect((await report()).groups).toHaveLength(1);
    await sql(
      'UPDATE xpm_connection SET connection_revision=connection_revision+1 WHERE id=1',
    ).run();
    expect(await report()).toMatchObject({ connectionRevision: 8, revision: 0, groups: [] });
    expect(await saved()).toMatchObject({ groups_json: '[]', synced_at: null });
  });
});
