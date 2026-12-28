import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PilotAction, PilotData, PilotRequest } from '../server/xpm-groups/types';
import type { Env } from '../worker/env';
import { createApp } from '../worker/index';

const origin = 'https://xpm-read-test.versatiletimekeeping.com.au';
const pilot = '/api/xpm-groups/pilot?from=2026-12-16&to=2026-12-16';
const admin = 'pilot@example.test';
const colleague = 'member@example.test';
const otherAdmin = 'another-admin@example.test';
const observer = 'observer@example.test';
const team = [
  { email: admin, name: 'Owner' },
  { email: colleague, name: 'Colleague' },
];
const now = Date.parse('2026-12-16T03:00:00Z');
const tenant = '10000000-0000-4000-8000-000000000001';
const connection = '20000000-0000-4000-8000-000000000001';
const first = 'aa000000-0000-0000-0000-000000000001';
const second = 'aa000000-0000-0000-0000-000000000002';
const client = { uuid: first, name: 'Example', active: true };
const groups = [
  {
    uuid: 'bb000000-0000-0000-0000-000000000001',
    name: 'One',
    clients: [client, { ...client, uuid: second }],
  },
  { uuid: 'bb000000-0000-0000-0000-000000000002', name: 'Two', clients: [client] },
];
const network = vi.fn(async () => {
  throw new Error('Shared pilot must stay local');
});
const app = createApp(async (request) => {
  const email = request.headers.get('X-Test-Email')!;
  return { subject: email, email, displayName: 'Same display name' };
});
const sql = (query: string) => env.DB.prepare(query);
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
    sql(`UPDATE xpm_client_groups SET tenant_id=?,connection_id=?,connection_revision=7,revision=3,
      synced_at=?,synced_by='fixture',groups_json=? WHERE id=1`).bind(
      tenant,
      connection,
      now,
      JSON.stringify(groups),
    ),
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(network).not.toHaveBeenCalled();
});

function call(
  email: string,
  body?: unknown,
  {
    path = pilot,
    bindings = {},
    csrf = 'fixture',
    host = origin,
  }: {
    path?: string;
    bindings?: Partial<Env>;
    csrf?: string;
    host?: string;
  } = {},
) {
  const config: Env = {
    DB: env.DB,
    ASSETS: { fetch: network } as unknown as Fetcher,
    ACCESS_TEAM_DOMAIN: 'https://example.cloudflareaccess.com',
    ACCESS_AUD: 'fixture',
    ALLOWED_EMAIL_DOMAIN: 'example.test',
    ADMIN_EMAILS: `${admin},${otherAdmin}`,
    REPORT_VIEWER_EMAILS: observer,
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
    XPM_PILOT_TEAM: JSON.stringify(team),
    ...bindings,
  };
  return app.fetch(
    new Request(host + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'X-Test-Email': email,
        Cookie: 'timekeeper.csrf=fixture',
        'X-CSRF-Token': csrf,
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
const select = { action: 'select', clientUuid: first } as const;
const manual = {
  action: 'manual',
  clientUuid: first,
  startLocal: '2026-12-16T09:00',
  durationMinutes: 30,
  billable: true,
  note: 'Sensitive text',
} as const;

async function data(email: string, body?: PilotRequest, options?: Parameters<typeof call>[2]) {
  const response = await call(email, body, options);
  const result = (await response.json()) as PilotData;
  expect(response.status, JSON.stringify(result)).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return result;
}

describe('shared pilot participants', () => {
  it('keeps the second participant an employee and restricts them to pilot work', async () => {
    const session = await call(colleague.toUpperCase(), undefined, { path: '/api/session' });
    expect(await session.json()).toMatchObject({
      user: {
        role: 'employee',
        canUsePilot: true,
        pilotOnly: true,
        canViewReports: false,
        canViewGroups: false,
        canManageSchedule: false,
        canReviewBilling: false,
      },
    });
    const owner = await call(admin, undefined, { path: '/api/session' });
    expect(await owner.json()).toMatchObject({ user: { role: 'admin', canUsePilot: true } });
    expect((await call(admin, undefined, { path: '/api/users' })).status).toBe(200);
    for (const path of [
      '/api/users',
      '/api/dashboard',
      '/api/entries',
      '/api/catalog',
      '/api/schedule',
      '/api/xpm-groups',
      '/api/xpm-groups/options',
    ]) {
      expect((await call(colleague, undefined, { path })).status, path).toBe(403);
    }
    for (const path of ['/api/entries', '/api/clock-in', '/api/xpm-groups/sync']) {
      expect((await call(colleague, {}, { path })).status, path).toBe(403);
    }
    for (const email of [observer, 'other@example.test', 'member@elsewhere.test']) {
      expect((await call(email)).status).toBe(403);
      expect((await call(email, request(0, select))).status).toBe(403);
    }
    expect((await call(colleague, request(0, select), { csrf: 'wrong' })).status).toBe(403);
    expect((await call(colleague, { ...request(0, select), staffId: 'staff-1' })).status).toBe(400);
    expect((await data(colleague)).revision).toBe(0);
  });

  it('limits team visibility to the configured pair on the isolated host', async () => {
    const owner = await data(admin);
    expect(owner.team).toHaveLength(2);
    expect(owner.team).toContainEqual({
      staffId: expect.any(String),
      name: 'Colleague',
      self: false,
      clients: [],
    });
    expect(new Set(owner.team?.map((row) => row.staffId)).size).toBe(2);
    expect((await data(otherAdmin)).team).toBeUndefined();
    expect(
      (await data(admin, undefined, { bindings: { XPM_PILOT_TEAM: undefined } })).team,
    ).toBeUndefined();
    for (const XPM_PILOT_TEAM of [
      undefined,
      'invalid',
      JSON.stringify([team[1], team[1]]),
      JSON.stringify([...team, { email: observer, name: 'Extra' }]),
    ]) {
      expect((await call(colleague, undefined, { bindings: { XPM_PILOT_TEAM } })).status).toBe(403);
      expect(
        (await call(colleague, undefined, { path: '/api/dashboard', bindings: { XPM_PILOT_TEAM } }))
          .status,
      ).toBe(403);
    }
    for (const options of [
      { host: 'https://timekeeper.example.test' },
      { bindings: { XPM_TIME_ENABLED: 'true' } },
    ]) {
      expect([403, 404]).toContain((await call(colleague, request(0, select), options)).status);
    }
  });
});

describe('shared pilot reports and private entries', () => {
  it('shares only staff totals, clips at Brisbane midnight and counts a client in two groups once per staff member', async () => {
    await data(admin, request(0, select));
    await data(colleague, request(0, select));
    await data(otherAdmin, request(0, select));
    await data(otherAdmin, request(1, manual));
    const overnight = { ...manual, startLocal: '2026-12-15T23:50' };
    const own = await data(admin, request(1, overnight));
    const peer = await data(
      colleague,
      request(1, {
        ...overnight,
        durationMinutes: 15,
        billable: false,
        note: 'Other private text',
      }),
    );
    expect(peer.selected).toEqual([client]);
    expect(peer.entries).toHaveLength(1);
    expect(JSON.stringify(peer)).not.toContain(own.entries[0].id);
    expect(JSON.stringify(peer)).not.toContain(manual.note);
    expect(JSON.stringify(peer)).not.toContain(admin);
    const refreshed = await data(admin);
    expect(refreshed.entries).toEqual(own.entries);
    expect(JSON.stringify(refreshed)).not.toContain(peer.entries[0].id);
    expect(JSON.stringify(refreshed)).not.toContain(peer.entries[0].note);
    expect(JSON.stringify(refreshed)).not.toContain(colleague);
    const expected = [
      {
        name: 'Owner',
        self: true,
        clients: [
          {
            uuid: first,
            time: { localId: first, entryCount: 1, billableMs: 1200000, nonBillableMs: 0 },
          },
        ],
      },
      {
        name: 'Colleague',
        self: false,
        clients: [
          {
            uuid: first,
            time: { localId: first, entryCount: 1, billableMs: 0, nonBillableMs: 300000 },
          },
        ],
      },
    ];
    expect(refreshed.team).toHaveLength(2);
    for (const row of expected) {
      const result = refreshed.team?.find((item) => item.name === row.name);
      expect(result).toEqual({ ...row, staffId: expect.any(String) });
      expect(peer.team).toContainEqual({ ...row, staffId: result?.staffId, self: !row.self });
    }
    const prior = await data(admin, undefined, {
      path: pilot.replaceAll('2026-12-16', '2026-12-15'),
    });
    expect(
      prior.team?.map((row) => row.clients[0].time.billableMs + row.clients[0].time.nonBillableMs),
    ).toEqual([600000, 600000]);
    const reset = await data(admin, request(2, { action: 'reset', confirm: true }));
    expect(reset.entries).toHaveLength(0);
    expect(reset.selected).toHaveLength(0);
    expect(reset.team?.find((item) => !item.self)).toMatchObject(expected[1]);
    expect((await data(colleague)).entries).toEqual(peer.entries);
  });

  it('excludes stale grants and removed clients from shared totals without changing the original ledger', async () => {
    await data(colleague, request(0, select));
    const own = await data(colleague, request(1, manual));
    const shared = async () => (await data(admin)).team?.find((row) => !row.self)?.clients;
    expect(await shared()).toHaveLength(1);
    await sql('UPDATE xpm_group_pilots SET connection_revision=6').run();
    expect(await shared()).toEqual([]);
    await sql('UPDATE xpm_group_pilots SET connection_revision=7').run();
    await sql('UPDATE xpm_client_groups SET revision=4,groups_json=? WHERE id=1')
      .bind(JSON.stringify([{ ...groups[0], clients: [{ ...client, uuid: second }] }]))
      .run();
    expect(await shared()).toEqual([]);
    expect((await data(colleague)).entries).toEqual(own.entries);
  });

  it('enforces ownership even for an administrator, prevents stale and overlapping edits and allows moving an entry to a selected client', async () => {
    await data(admin, request(0, select));
    await data(colleague, request(0, select));
    const peer = await data(colleague, request(1, manual));
    const entryId = peer.entries[0].id;
    const edit = {
      ...manual,
      action: 'edit',
      entryId,
      durationMinutes: 45,
      note: 'Adjusted',
    } as const;
    for (const action of [
      edit,
      { action: 'delete', entryId },
      { action: 'annotate', entryId, note: 'Other', billable: false },
    ] as const) {
      expect((await call(admin, request(1, action))).status).toBe(409);
    }
    expect((await call(colleague, request(1, edit))).status).toBe(409);
    expect((await call(colleague, request(2, { ...edit, clientUuid: second }))).status).toBe(409);
    expect((await data(colleague)).entries).toEqual(peer.entries);
    await data(colleague, request(2, { ...select, clientUuid: second }));
    await data(colleague, request(3, { ...manual, startLocal: '2026-12-16T09:45' }));
    expect(
      (await call(colleague, request(4, { ...edit, clientUuid: second, durationMinutes: 46 })))
        .status,
    ).toBe(409);
    const saved = await data(
      colleague,
      request(4, { ...edit, clientUuid: second, billable: false }),
    );
    expect(saved.entries).toHaveLength(2);
    expect(saved.entries.find((item) => item.id === entryId)).toMatchObject({
      clientUuid: second,
      startAt: peer.entries[0].startAt,
      endAt: peer.entries[0].startAt + 2700000,
      note: 'Adjusted',
      billable: false,
    });
    const owner = await data(admin);
    expect(owner.selected).toEqual([client]);
    expect(owner.entries).toHaveLength(0);
    expect(
      owner.team?.find((row) => !row.self)?.clients.find((item) => item.uuid === second)?.time,
    ).toEqual({
      localId: second,
      entryCount: 1,
      billableMs: 0,
      nonBillableMs: 2700000,
    });
  });

  it('excludes running time and preserves a minute-aligned timer when editing its note and billable status', async () => {
    await data(colleague, request(0, select));
    const active = await data(
      colleague,
      request(1, { action: 'start', clientUuid: first, note: 'Timer', billable: true }),
    );
    const entryId = active.entries[0].id;
    const annotate = { action: 'annotate', entryId, billable: false, note: 'Reviewed' } as const;
    const peerTime = async () =>
      (await data(admin)).team?.find((row) => !row.self)?.clients[0]?.time;
    expect((await peerTime())?.entryCount ?? 0).toBe(0);
    expect((await call(admin, request(0, { action: 'stop', entryId }))).status).toBe(409);
    expect((await call(colleague, request(2, annotate))).status).toBe(409);
    vi.mocked(Date.now).mockReturnValue(now + 60000);
    const finished = await data(colleague, request(2, { action: 'stop', entryId }));
    expect(await peerTime()).toMatchObject({ entryCount: 1, billableMs: 60000, nonBillableMs: 0 });
    expect((await call(colleague, request(3, { ...manual, action: 'edit', entryId }))).status).toBe(
      409,
    );
    expect((await call(admin, request(0, annotate))).status).toBe(409);
    const updated = await data(colleague, request(3, annotate));
    expect(updated.entries).toEqual([
      { ...finished.entries[0], billable: false, note: 'Reviewed' },
    ]);
    expect(await peerTime()).toMatchObject({ entryCount: 1, billableMs: 0, nonBillableMs: 60000 });
  });
});
