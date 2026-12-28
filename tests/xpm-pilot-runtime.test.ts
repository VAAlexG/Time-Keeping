import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PilotAction, PilotData, PilotRequest } from '../server/xpm-groups/types';
import type { Env } from '../worker/env';
import { createApp } from '../worker/index';

const origin = 'https://xpm-read-test.versatiletimekeeping.com.au';
const pilot = '/api/xpm-groups/pilot?from=2026-12-16&to=2026-12-16';
const admin = 'pilot@example.test',
  other = 'another-admin@example.test',
  viewer = 'viewer@example.test';
const tenant = '10000000-0000-4000-8000-000000000001';
const connection = '20000000-0000-4000-8000-000000000001';
const now = Date.parse('2026-12-16T03:00:00Z');
const guid = (n: number) => `aa000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const clients = Array.from({ length: 11 }, (_, i) => ({
  uuid: guid(i + 1),
  name: `Example ${i + 1}`,
  active: true,
}));
const first = guid(1),
  second = guid(2);
const groups = [
  { uuid: guid(20), name: 'Firm A', clients },
  {
    uuid: guid(21),
    name: 'Firm B',
    clients: [
      clients[0],
      { uuid: guid(12), name: clients[0].name, active: false },
      { uuid: guid(13), name: 'Unknown status' },
    ],
  },
];
const sql = (query: string) => env.DB.prepare(query);
const stored = async () =>
  (await sql('SELECT * FROM xpm_group_pilots ORDER BY actor_id').all()).results;
const directory = (connectionRevision = 7, directoryRevision = 3) =>
  sql(`UPDATE xpm_client_groups SET tenant_id=?,connection_id=?,connection_revision=?,revision=?,
    synced_at=?,synced_by='fixture',groups_json=? WHERE id=1`).bind(
    tenant,
    connection,
    connectionRevision,
    directoryRevision,
    now,
    JSON.stringify(groups),
  );
const network = vi.fn(async () => {
  throw new Error('Pilot must not use the network');
});
const identity = async (request: Request) => {
  const email = request.headers.get('X-Test-Email')!;
  return { subject: email, email, displayName: email };
};
const app = createApp(identity),
  proof = createApp(identity, { xpmReadOnly: true });

type Context = {
  email?: string;
  origin?: string;
  bindings?: Partial<Env>;
  csrf?: string;
  path?: string;
  proofOnly?: boolean;
};
function call(body?: unknown, context: Context = {}) {
  const config: Env = {
    DB: env.DB,
    ASSETS: { fetch: network } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: 'https://example.cloudflareaccess.com',
    ACCESS_AUD: 'fixture',
    ALLOWED_EMAIL_DOMAIN: 'example.test',
    ADMIN_EMAILS: `${admin},${other}`,
    REPORT_VIEWER_EMAILS: viewer,
    RESEND_API_KEY: '',
    EMAIL_FROM: 'fixture@example.test',
    WEEKLY_REPORT_RECIPIENT: '',
    REPORT_TEST_RECIPIENT: '',
    XPM_REDIRECT_URI: `${origin}/api/xpm/oauth/callback`,
    XPM_ENABLED: 'true',
    XPM_CATALOGUE_ENABLED: 'true',
    XPM_TIME_ENABLED: 'false',
    XPM_READ_ENABLED: 'false',
    XERO_ENABLED: 'false',
    XPM_CONSENT_RESET_ENABLED: 'false',
    ...context.bindings,
  };
  return (context.proofOnly ? proof : app).fetch(
    new Request((context.origin ?? origin) + (context.path ?? pilot), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'X-Test-Email': context.email ?? admin,
        Cookie: 'timekeeper.csrf=fixture',
        'X-CSRF-Token': context.csrf ?? 'fixture',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    config,
  );
}
const request = (expectedRevision: number, action: PilotAction): PilotRequest => ({
  expectedRevision,
  expectedDirectoryRevision: 3,
  expectedConnectionRevision: 7,
  ...action,
});
const select = (clientUuid = first): PilotAction => ({ action: 'select', clientUuid });
const manual = {
  action: 'manual',
  clientUuid: first,
  startLocal: '2026-12-16T09:00',
  durationMinutes: 30,
  billable: true,
  note: '',
} as const;
const start = { action: 'start', clientUuid: first, billable: false, note: 'Timer note' } as const;
const reset = { action: 'reset', confirm: true } as const;
async function data(body?: PilotRequest, context: Context = {}) {
  const response = await call(body, context);
  const result = (await response.json()) as PilotData;
  expect(response.status, JSON.stringify(result)).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return result;
}
async function rejected(body: unknown, status = 409, context: Context = {}) {
  const before = await stored();
  const response = await call(body, context);
  expect(response.status, await response.text()).toBe(status);
  expect(await stored()).toEqual(before);
}
async function session(context: Context = {}) {
  const response = await call(undefined, { ...context, path: '/api/session' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { user: { canUsePilot: boolean } }).user.canUsePilot;
}

beforeEach(async () => {
  network.mockClear();
  vi.stubGlobal('fetch', network);
  vi.spyOn(Date, 'now').mockReturnValue(now);
  await env.DB.batch([
    sql('UPDATE xpm_connection SET connected=0 WHERE id=1'),
    sql(`UPDATE xpm_connection SET tenant_id=?,connection_id=?,connection_revision=7,connected=1,
      reconnect_required=0,encrypted_tokens='unused',scopes_json='[]' WHERE id=1`).bind(
      tenant,
      connection,
    ),
    directory(),
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(network).not.toHaveBeenCalled();
});

describe('private pilot route boundaries', () => {
  it('requires an administrator and CSRF for changes, even when reports are available', async () => {
    expect(await session()).toBe(true);
    for (const email of [viewer, 'employee@example.test']) {
      expect((await call(undefined, { email, path: '/api/session' })).status).toBe(403);
      expect((await call(undefined, { email, path: '/api/dashboard' })).status).toBe(403);
      expect((await call(undefined, { email })).status).toBe(403);
      await rejected(request(0, select()), 403, { email });
    }
    await rejected(request(0, select()), 403, { csrf: 'wrong' });
    expect(await stored()).toEqual([]);
  });

  it('is unavailable elsewhere, including similar origins and missing safety flags', async () => {
    const contexts: Context[] = [
      { proofOnly: true },
      { origin: 'https://timekeeper.example.test' },
      { origin: origin + '.example.test' },
      { origin: origin + ':8443' },
      { origin: origin.replace('https:', 'http:') },
      { bindings: { XPM_REDIRECT_URI: origin + '/api/xpm/oauth/callback?other=1' } },
      { bindings: { XPM_REDIRECT_URI: undefined } },
      { bindings: { XPM_ENABLED: 'false' } },
      { bindings: { XPM_CATALOGUE_ENABLED: 'false' } },
    ];
    for (const flag of [
      'XPM_TIME_ENABLED',
      'XPM_READ_ENABLED',
      'XERO_ENABLED',
      'XPM_CONSENT_RESET_ENABLED',
    ])
      contexts.push({ bindings: { [flag]: 'true' } }, { bindings: { [flag]: undefined } });
    for (const context of contexts) {
      expect(await session(context), JSON.stringify(context)).toBe(false);
      expect((await call(undefined, context)).status).toBe(404);
      expect((await call(request(0, select()), context)).status).toBe(404);
    }
    expect(await stored()).toEqual([]);
  });

  it('validates the whole request and report dates before saving', async () => {
    await rejected({ ...request(0, select()), actorId: 'forged' }, 400);
    await rejected({ ...request(0, select()), expectedRevision: '0' }, 400);
    await rejected({ ...request(0, select()), expectedDirectoryRevision: undefined }, 400);
    await rejected(request(0, select('../bad')), 400);
    await rejected(request(0, select()), 400, {
      path: pilot.replace('from=2026-12-16', 'from=2026-12-17'),
    });
    await rejected(request(0, select()), 400, { path: '/api/xpm-groups/pilot' });
    expect(await stored()).toEqual([]);
  });
});

describe('isolated pilot selection and entries', () => {
  it('shows all groups but reports only selected pilot time, clipping Brisbane days and retaining the complete ledger', async () => {
    const initial = await data();
    expect(initial).toMatchObject({
      from: '2026-12-16',
      to: '2026-12-16',
      connectionRevision: 7,
      directoryRevision: 3,
      revision: 0,
      syncedAt: now,
      selected: [],
      entries: [],
      groups: groups.map((g) => ({
        ...g,
        clients: g.clients.map((client) => ({ ...client, time: null })),
      })),
    });
    expect(await stored()).toEqual([]);
    const chosen = await data(request(0, select()));
    expect(chosen.selected).toEqual([clients[0]]);
    expect(chosen.groups[0].clients[0].time).toMatchObject({
      entryCount: 0,
      billableMs: 0,
      nonBillableMs: 0,
    });
    await data(request(1, { ...manual, startLocal: '2026-12-15T23:45' }));
    const result = await data(
      request(2, { ...manual, billable: false, durationMinutes: 1, note: 'x'.repeat(240) }),
    );
    expect(result.entries).toContainEqual({
      id: expect.any(String),
      clientUuid: first,
      source: 'manual',
      startAt: Date.parse('2026-12-15T13:45:00Z'),
      endAt: Date.parse('2026-12-15T14:15:00Z'),
      billable: true,
      note: '',
    });
    for (const row of result.groups) {
      expect(row.clients[0].time).toMatchObject({
        entryCount: 2,
        billableMs: 900000,
        nonBillableMs: 60000,
      });
      expect(row.clients.slice(1).every((client) => client.time === null)).toBe(true);
    }
    const prior = await data(undefined, { path: pilot.replaceAll('2026-12-16', '2026-12-15') });
    expect(prior.entries).toEqual(result.entries);
    expect(prior.groups[0].clients[0].time).toMatchObject({
      entryCount: 1,
      billableMs: 900000,
      nonBillableMs: 0,
    });
  });

  it('refuses inactive, unknown and duplicate identities, and limits selection to ten distinct active members', async () => {
    for (const id of [guid(12), guid(13), guid(14)]) await rejected(request(0, select(id)));
    await rejected(request(0, manual));
    await rejected(request(0, start));
    await data(request(0, select()));
    await rejected(request(1, select()));
    for (let n = 2; n <= 10; n++) await data(request(n - 1, select(guid(n))));
    await rejected(request(10, select(guid(11))));
    await data(request(10, { action: 'deselect', clientUuid: first }));
    const changed = await data(request(11, select(guid(11))));
    expect(changed.revision).toBe(12);
    expect(changed.selected).toHaveLength(10);
    expect(changed.selected).not.toContainEqual(clients[0]);
  });

  it('validates local dates, durations and notes and disallows overlapping time across clients', async () => {
    await data(request(0, select()));
    await data(request(1, select(second)));
    for (const bad of [
      { startLocal: '2026-02-29T12:00' },
      { startLocal: '2026-12-15T24:00' },
      { startLocal: '2026-12-16T09:00:00Z' },
      { durationMinutes: 0 },
      { durationMinutes: 1441 },
      { durationMinutes: 1.5 },
      { note: 'x'.repeat(241) },
      { billable: 1 },
    ])
      await rejected({ ...request(2, manual), ...bad }, 400);
    await data(request(2, manual));
    await rejected(request(3, { ...manual, clientUuid: second, startLocal: '2026-12-16T09:29' }));
    await rejected(
      request(3, {
        ...manual,
        clientUuid: second,
        startLocal: '2026-12-16T08:59',
        durationMinutes: 60,
      }),
    );
    await data(request(3, { ...manual, clientUuid: second, startLocal: '2026-12-16T09:30' }));
    const end = await data(
      request(4, { ...manual, startLocal: '2026-12-15T09:00', durationMinutes: 1440 }),
    );
    expect(end.entries).toHaveLength(3);
  });

  it('runs one timer per administrator and counts it only when stopped', async () => {
    await data(request(0, select()));
    await data(request(1, select(second)));
    const running = await data(request(2, start));
    expect(running.entries).toEqual([
      {
        id: expect.any(String),
        clientUuid: first,
        source: 'timer',
        startAt: now,
        endAt: null,
        billable: false,
        note: start.note,
      },
    ]);
    expect(running.groups[0].clients[0].time?.entryCount).toBe(0);
    await rejected(request(3, { ...start, clientUuid: second }));
    await rejected(request(3, { action: 'stop', entryId: crypto.randomUUID() }));
    vi.mocked(Date.now).mockReturnValue(now + 90000);
    const stop = { action: 'stop', entryId: running.entries[0].id } as const;
    const finished = await data(request(3, stop));
    expect(finished.entries[0].endAt).toBe(now + 90000);
    expect(finished.groups[0].clients[0].time).toMatchObject({
      entryCount: 1,
      nonBillableMs: 90000,
      billableMs: 0,
    });
    await rejected(request(4, stop));
  });

  it('keeps entries and revisions separate across admins and requires a confirmed reset', async () => {
    await data(request(0, select()));
    const own = await data(request(1, { ...manual, note: 'Private pilot entry' }));
    const entryId = own.entries[0].id;
    const actor = { email: other };
    const unrelated = await data(undefined, actor);
    expect(unrelated).toMatchObject({ revision: 0, selected: [], entries: [] });
    await data(request(0, select(second)), actor);
    await rejected(request(1, { action: 'delete', entryId }), 409, actor);
    await rejected(request(2, { action: 'deselect', clientUuid: first }));
    await rejected({ ...request(2, reset), confirm: false }, 400);
    expect(await data()).toEqual(own);
    const removed = await data(request(2, { action: 'delete', entryId }));
    expect(removed.entries).toEqual([]);
    await data(request(3, start));
    expect(await data(request(4, reset))).toMatchObject({ revision: 5, selected: [], entries: [] });
    await rejected(request(0, select()));
    expect(await data(undefined, actor)).toMatchObject({
      revision: 1,
      selected: [clients[1]],
      entries: [],
    });
  });
});

describe('pilot concurrency and storage', () => {
  it('saves only one concurrent change per revision, including the first insert', async () => {
    await data();
    for (const revision of [0, 1]) {
      const responses = await Promise.all(
        [1, 2].map((n) => call(request(revision, select(guid(revision * 2 + n))))),
      );
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      const successful = (await responses.find((r) => r.status === 200)!.json()) as PilotData;
      expect(successful.revision).toBe(revision + 1);
      expect(successful.selected).toHaveLength(revision + 1);
      expect(await data()).toEqual(successful);
    }
    expect(await stored()).toHaveLength(1);
  });

  it('checks every revision and prevents new time for a previously selected client that becomes inactive', async () => {
    await data(request(0, select()));
    const original = await data(request(1, manual));
    await rejected(request(1, reset));
    await rejected({ ...request(2, reset), expectedConnectionRevision: 6 });
    const refreshed = groups.map((g) => ({
      ...g,
      clients: g.clients.map((c) => (c.uuid === first ? { ...c, active: false } : c)),
    }));
    await sql('UPDATE xpm_client_groups SET revision=4,groups_json=? WHERE id=1')
      .bind(JSON.stringify(refreshed))
      .run();
    await rejected(request(2, reset));
    await rejected({ ...request(2, start), expectedDirectoryRevision: 4 });
    expect(await data()).toMatchObject({
      directoryRevision: 4,
      revision: 2,
      selected: [{ ...clients[0], active: false }],
      entries: original.entries,
    });
  });

  it.each(['connected=0', 'connection_revision=8', 'reconnect_required=1'])(
    'retires every pilot on a grant change (%s), but preserves pilots during token rotation',
    async (change) => {
      await data(request(0, select()));
      await data(request(0, select(second)), { email: other });
      await sql('UPDATE xpm_connection SET token_revision=token_revision+1 WHERE id=1').run();
      expect(await stored()).toHaveLength(2);
      await sql(`UPDATE xpm_connection SET ${change} WHERE id=1`).run();
      expect(await stored()).toEqual([]);
      await rejected(undefined);
      await rejected(request(1, manual));
      await sql(
        'UPDATE xpm_connection SET connected=1,reconnect_required=0,connection_revision=8 WHERE id=1',
      ).run();
      await rejected(undefined);
      await directory(8).run();
      expect(await data()).toMatchObject({
        connectionRevision: 8,
        revision: 0,
        selected: [],
        entries: [],
      });
      await rejected(request(0, select()));
    },
  );

  it('keeps all 250 entries and rejects both timer and manual additions until space is available', async () => {
    await data(request(0, select()));
    const entries = Array.from({ length: 249 }, (_, i) => {
      const startAt = now - 86400000 - i * 60000;
      return {
        id: crypto.randomUUID(),
        clientUuid: first,
        startAt,
        endAt: startAt + 60000,
        billable: true,
        note: '',
      };
    });
    await sql('UPDATE xpm_group_pilots SET entries_json=?').bind(JSON.stringify(entries)).run();
    expect((await data(request(1, manual))).entries).toHaveLength(250);
    await rejected(request(2, start));
    await rejected(request(2, { ...manual, startLocal: '2026-12-16T10:00' }));
    await data(request(2, { action: 'delete', entryId: entries[0].id }));
    expect((await data(request(3, start))).entries).toHaveLength(250);
  });

  it('leaves the selected connection, directory, staged review, live time and delivery tables unchanged', async () => {
    const run = crypto.randomUUID();
    await env.DB.batch([
      sql(`INSERT INTO xpm_catalogue_runs(id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at)
        VALUES(?,?,?,7,0,'running','fixture',1)`).bind(run, tenant, connection),
      sql("INSERT INTO xpm_catalogue_items VALUES(?,'client',?,NULL,?)").bind(
        run,
        first,
        JSON.stringify(clients[0]),
      ),
      sql(
        "UPDATE xpm_catalogue_runs SET state='staged',completed_at=2,snapshot_sha256='hash',client_count=1,review_revision=1 WHERE id=?",
      ).bind(run),
      sql(
        "INSERT INTO xpm_catalogue_decisions VALUES(?,'client',?,'create',?,NULL,'fixture',3)",
      ).bind(run, first, crypto.randomUUID()),
    ]);
    const tables = [
      'xpm_connection',
      'xpm_client_groups',
      'xpm_catalogue_control',
      'xpm_catalogue_runs',
      'xpm_catalogue_items',
      'xpm_catalogue_decisions',
      'xpm_catalogue_client_links',
      'xpm_catalogue_job_links',
      'clients',
      'jobs',
      'time_entries',
      'xpm_time_deliveries',
      'xpm_time_receipts',
      'xero_projects_upload_outbox',
    ];
    const snapshot = async () =>
      (await env.DB.batch(tables.map((t) => sql(`SELECT * FROM ${t}`)))).map((r) => r.results);
    const before = await snapshot();
    await data(request(0, select()));
    await data(request(1, manual));
    await data(request(2, start));
    expect(await snapshot()).toEqual(before);
    await data(request(3, reset));
    expect(await snapshot()).toEqual(before);
  });
});
