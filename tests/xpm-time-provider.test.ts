import { describe, expect, it, vi } from 'vitest';
import { createTimeReceipt, listStaff, readJobTasks, readTime } from '../server/xpm-time/provider';
import { validatePayload, type TimeAuth, type TimePayload } from '../server/xpm-time/types';

const TENANT = '10000000-0000-4000-8000-000000000001';
const CONNECTION = '20000000-0000-4000-8000-000000000001';
const STAFF = '30000000-0000-4000-8000-000000000001';
const JOB = '40000000-0000-4000-8000-000000000001';
const CLIENT = '50000000-0000-4000-8000-000000000001';
const TASK = '60000000-0000-4000-8000-000000000001';
const GENERIC = '70000000-0000-4000-8000-000000000001';
const TIME = '80000000-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-12-12T00:00:00Z');
const auth: TimeAuth = {
  token: 'synthetic-provider-token',
  tenantId: TENANT,
  tenantType: 'PRACTICEMANAGER',
  connectionId: CONNECTION,
  connectionRevision: 1,
  scopes: ['practicemanager.staff.read', 'practicemanager.job.read', 'practicemanager.time'],
};
const payload: TimePayload = {
  job: 'J000123',
  taskUuid: TASK,
  staffUuid: STAFF,
  date: '20261212',
  minutes: 60,
  note: 'Reviewed client description',
};
function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
function fetchBody(body: unknown) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(body));
}
function remote(overrides: Record<string, unknown> = {}) {
  return {
    status: 'OK',
    time: {
      uuid: TIME,
      job: { id: payload.job },
      task: { uuid: TASK },
      staff: { uuid: STAFF },
      date: '2026-12-12T00:00:00',
      minutes: 60,
      note: payload.note,
      billable: true,
      invoiceTaskUuid: '',
      ...overrides,
    },
  };
}
function job(overrides: Record<string, unknown> = {}) {
  return {
    status: 'OK',
    job: {
      id: payload.job,
      uuid: JOB,
      name: 'Example annual work',
      client: { uuid: CLIENT },
      tasks: [
        { uuid: TASK, taskUuid: GENERIC, name: 'Example work', billable: true, completed: false },
      ],
      ...overrides,
    },
  };
}

describe('XPM staff and task discovery', () => {
  it('keeps task-instance and generic task identifiers distinct and uses only bounded fixed GET destinations', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe('https://api.xero.com');
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' });
      expect(new Headers(init?.headers).get('Xero-Tenant-Id')).toBe(TENANT);
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${auth.token}`);
      expect(url.searchParams.get('fields')).toBeTruthy();
      return url.pathname.endsWith('staff.api/list')
        ? json({
            status: 'OK',
            staffList: [{ uuid: STAFF, name: 'Synthetic staff', email: 'staff@example.test' }],
          })
        : json(job());
    });
    expect(await listStaff(auth, { fetcher })).toEqual([
      { uuid: STAFF, name: 'Synthetic staff', email: 'staff@example.test' },
    ]);
    expect((await readJobTasks(auth, payload.job, { fetcher })).tasks[0]).toMatchObject({
      uuid: TASK,
      taskUuid: GENERIC,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['../other', '..', '.', 'https://outside.example.test/path', 'J\\123', 'J\n123'])(
    'rejects path-like job numbers before fetch: %s',
    async (number) => {
      const fetcher = fetchBody(job());
      await expect(readJobTasks(auth, number, { fetcher })).rejects.toHaveProperty('code');
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: 'ERROR', errorDescription: 'PRIVATE-MARKER' },
    { status: 'OK', staffList: {} },
    { status: 'OK', staffList: [{ uuid: STAFF, name: 'Staff', phone: 'private' }] },
    {
      status: 'OK',
      staffList: [
        { uuid: STAFF, name: 'Staff' },
        { uuid: STAFF.toUpperCase(), name: 'Again' },
      ],
    },
    { status: 'OK', staffList: [], pagination: { next: 'https://outside.example.test' } },
  ])(
    'rejects unsuccessful/partial/overbroad staff discovery without exposing provider text',
    async (body) => {
      try {
        await listStaff(auth, { fetcher: fetchBody(body) });
        expect.fail('Expected failure');
      } catch (error) {
        expect(error).toHaveProperty('code', 'RESPONSE');
        expect(String(error)).not.toContain('PRIVATE-MARKER');
      }
    },
  );

  it.each([
    { id: 'J000999' },
    { uuid: undefined },
    { client: { uuid: CLIENT, name: 'Unrequested private data' } },
    { tasks: [{ uuid: TASK, name: 'Task', billable: true, completed: false }] },
    { tasks: [{ uuid: TASK, taskUuid: GENERIC, name: 'Task', billable: 'Yes', completed: false }] },
  ])('requires the expected job and documented task identifiers', async (overrides) => {
    await expect(
      readJobTasks(auth, payload.job, { fetcher: fetchBody(job(overrides)) }),
    ).rejects.toHaveProperty('code', 'RESPONSE');
  });
});

describe('XPM duration-write boundary', () => {
  it('is disabled by default and rejects mixed/wrong grants before any POST', async () => {
    const fetcher = fetchBody(remote());
    await expect(createTimeReceipt(auth, payload, { fetcher })).rejects.toHaveProperty(
      'code',
      'DISABLED',
    );
    for (const invalid of [
      { ...auth, tenantType: 'ORGANISATION' },
      { ...auth, scopes: ['practicemanager.time.read'] },
      { ...auth, scopes: [...auth.scopes, 'accounting.transactions'] },
      { ...auth, token: 'token\r\nHeader: value' },
    ])
      await expect(
        createTimeReceipt(invalid as TimeAuth, payload, { fetcher, writeEnabled: true }),
      ).rejects.toHaveProperty('code');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { minutes: 0 },
    { minutes: -1 },
    { minutes: 1.5 },
    { minutes: 1441 },
    { minutes: '60' },
    { date: '20260230' },
    { date: '2026-12-12' },
    { date: '20261212T00:00:00Z' },
    { billable: false },
    { externalId: 'invented' },
    { internalNote: 'PRIVATE' },
    { uuid: TIME },
  ])('does not silently coerce, round or invent unsupported payload fields: %j', async (extra) => {
    const fetcher = fetchBody(remote());
    await expect(
      createTimeReceipt(auth, { ...payload, ...extra } as unknown as TimePayload, {
        fetcher,
        writeEnabled: true,
      }),
    ).rejects.toHaveProperty('code');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends exactly the approved duration once, without claiming provider idempotency', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.xero.com/practicemanager/3.1/time.api/add');
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        credentials: 'omit',
        body: JSON.stringify(payload),
      });
      expect(new Headers(init?.headers).has('Idempotency-Key')).toBe(false);
      return json(remote());
    });
    expect(await createTimeReceipt(auth, payload, { fetcher, writeEnabled: true })).toBe(TIME);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    json({ status: 'ERROR', errorDescription: 'PRIVATE-MARKER' }),
    json({ status: 'OK', time: {} }),
    json({ error: 'PRIVATE-MARKER' }, 500),
    new Response('not-json', { headers: { 'Content-Type': 'text/plain' } }),
  ])('marks any unconfirmed POST result uncertain and never retries', async (response) => {
    const fetcher = vi.fn(async () => response);
    await expect(
      createTimeReceipt(auth, payload, { fetcher, writeEnabled: true }),
    ).rejects.toMatchObject({ writeOutcome: 'uncertain' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves response-time Retry-After but still quarantines the POST outcome', async () => {
    let now = NOW;
    const fetcher = vi.fn(async () => {
      now += 12000;
      return json({}, 429, { 'Retry-After': new Date(NOW + 30000).toUTCString() });
    });
    await expect(
      createTimeReceipt(auth, payload, { fetcher, writeEnabled: true, clock: () => now }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      retryAfterSeconds: 18,
      writeOutcome: 'uncertain',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('XPM canonical UUID readback', () => {
  it('reads the precise UUID and retains chargeability and invoice linkage without calling it payment', async () => {
    const fetcher = fetchBody(remote({ invoiceTaskUuid: GENERIC }));
    expect(await readTime(auth, TIME.toUpperCase(), { fetcher })).toEqual({
      uuid: TIME,
      jobNumber: payload.job,
      taskUuid: TASK,
      staffUuid: STAFF,
      workDate: '20261212',
      minutes: 60,
      note: payload.note,
      billable: true,
      invoiceTaskUuid: GENERIC,
    });
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).pathname).toBe(
      `/practicemanager/3.1/time.api/get/${TIME}`,
    );
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it.each([
    { uuid: JOB },
    { date: '2026-12-12T13:00:00' },
    { date: '2026-12-12T00:00:00Z' },
    { date: '2026-02-30T00:00:00' },
    { minutes: '60' },
    { billable: 'Yes' },
    { note: null },
    { task: { id: TASK } },
    { invoiceTaskUuid: 'bad' },
    { extra: 'private' },
  ])('fails closed on a different UUID or unproved response representation', async (overrides) => {
    await expect(
      readTime(auth, TIME, { fetcher: fetchBody(remote(overrides)) }),
    ).rejects.toHaveProperty('code', 'RESPONSE');
  });

  it('keeps exact accepted payload notes and calendar values rather than silently changing them', () => {
    expect(
      validatePayload({ ...payload, note: 'Line one\nLine two', date: '20240229' }),
    ).toMatchObject({ note: 'Line one\nLine two', date: '20240229' });
  });
});
