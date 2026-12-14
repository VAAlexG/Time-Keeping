import { boundedJson, retrySeconds, send } from '../xpm-read/http';
import { XpmReadProblem } from '../xpm-read/types';
import {
  integer,
  object,
  text,
  uuid,
  validJobNumber,
  validWorkDate,
  validateAuth,
  validatePayload,
  XpmTimeProblem,
  type JobTask,
  type ProviderOptions,
  type RemoteTime,
  type TimeAuth,
  type TimeJob,
  type TimePayload,
  type TimeStaff,
} from './types';

const ROOT = 'https://api.xero.com/practicemanager/3.1/';
export const STAFF_FIELDS = 'uuid,name,email';
export const JOB_TASK_FIELDS =
  'id,uuid,name,client.uuid,tasks.uuid,tasks.taskUuid,tasks.name,tasks.billable,tasks.completed';
export const TIME_FIELDS =
  'uuid,job.id,task.uuid,staff.uuid,date,minutes,note,billable,invoiceTaskUuid';
const READ_BYTES = 1024 * 1024;

function responseError(): never {
  throw new XpmTimeProblem('RESPONSE', 'XPM returned an unsupported or incomplete response.', 502);
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) responseError();
}
function envelope(body: unknown, resource: string): unknown {
  if (!object(body) || body.status !== 'OK') responseError();
  keys(body, ['status', resource]);
  return body[resource];
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') responseError();
  return value;
}
function parse<T>(read: () => T): T {
  try {
    return read();
  } catch {
    responseError();
  }
}

async function request(
  auth: TimeAuth,
  route: string,
  method: 'GET' | 'POST',
  options: ProviderOptions,
  fields?: string,
  payload?: TimePayload,
): Promise<unknown> {
  // route is assembled only from fixed resource paths and encoded validated identifiers.
  const url = new URL(route, ROOT);
  if (fields !== undefined) url.searchParams.set('fields', fields);
  const write = method === 'POST';
  let response: Response | undefined;
  try {
    response = await send(options.fetcher ?? fetch, url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Xero-Tenant-Id': auth.tenantId,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    if (response.status === 429)
      throw new XpmTimeProblem(
        'RATE_LIMIT',
        'Xero requested a pause.',
        429,
        retrySeconds(response, (options.clock ?? Date.now)()),
        write ? 'uncertain' : 'not_attempted',
      );
    if (!response.ok)
      throw new XpmTimeProblem(
        'PROVIDER_HTTP',
        'XPM did not confirm the request.',
        502,
        0,
        write ? 'uncertain' : 'not_attempted',
      );
    return await boundedJson(response, READ_BYTES);
  } catch (error) {
    if (response?.body && !response.body.locked)
      await response.body.cancel().catch(() => undefined);
    if (error instanceof XpmTimeProblem) throw error;
    const code =
      error instanceof XpmReadProblem && error.code === 'NETWORK' ? 'NETWORK' : 'RESPONSE';
    throw new XpmTimeProblem(
      code,
      write
        ? 'The create outcome is unconfirmed. Reconcile before any further delivery.'
        : 'The XPM read did not complete.',
      503,
      0,
      write ? 'uncertain' : 'not_attempted',
    );
  }
}

export async function listStaff(
  authInput: TimeAuth,
  options: ProviderOptions = {},
): Promise<TimeStaff[]> {
  const auth = validateAuth(authInput, ['practicemanager.staff.read']);
  const body = await request(auth, 'staff.api/list', 'GET', options, STAFF_FIELDS);
  return parse(() => {
    const items = envelope(body, 'staffList');
    if (!Array.isArray(items) || items.length > 10000) responseError();
    const seen = new Set<string>();
    return items.map((value): TimeStaff => {
      if (!object(value)) responseError();
      keys(value, ['uuid', 'name', 'email']);
      const id = uuid(value.uuid);
      if (seen.has(id)) responseError();
      seen.add(id);
      return {
        uuid: id,
        name: text(value.name, 512),
        email: value.email === undefined ? null : text(value.email, 320, true),
      };
    });
  });
}

export async function readJobTasks(
  authInput: TimeAuth,
  jobNumberInput: string,
  options: ProviderOptions = {},
): Promise<TimeJob> {
  const auth = validateAuth(authInput, ['practicemanager.job.read']);
  const jobNumber = validJobNumber(jobNumberInput);
  const body = await request(
    auth,
    `job.api/get/${encodeURIComponent(jobNumber)}`,
    'GET',
    options,
    JOB_TASK_FIELDS,
  );
  return parse(() => {
    const value = envelope(body, 'job');
    if (
      !object(value) ||
      !object(value.client) ||
      !Array.isArray(value.tasks) ||
      value.tasks.length > 2000
    )
      responseError();
    keys(value, ['id', 'uuid', 'name', 'client', 'tasks']);
    keys(value.client, ['uuid']);
    if (value.id !== jobNumber) responseError();
    const seen = new Set<string>();
    const tasks = value.tasks.map((task): JobTask => {
      if (!object(task)) responseError();
      keys(task, ['uuid', 'taskUuid', 'name', 'billable', 'completed']);
      const id = uuid(task.uuid);
      if (seen.has(id)) responseError();
      seen.add(id);
      return {
        uuid: id,
        taskUuid: uuid(task.taskUuid),
        name: text(task.name, 512),
        billable: bool(task.billable),
        completed: bool(task.completed),
      };
    });
    return {
      uuid: uuid(value.uuid),
      jobNumber,
      name: text(value.name, 512),
      clientUuid: uuid(value.client.uuid),
      tasks,
    };
  });
}

/** Returns the receipt UUID only; acceptance requires a separate canonical GET and comparison. */
export async function createTimeReceipt(
  authInput: TimeAuth,
  payloadInput: TimePayload,
  options: ProviderOptions & { writeEnabled?: boolean } = {},
): Promise<string> {
  if (options.writeEnabled !== true)
    throw new XpmTimeProblem('DISABLED', 'XPM time writes are disabled.', 503);
  const auth = validateAuth(authInput, ['practicemanager.time']);
  const payload = validatePayload(payloadInput);
  const body = await request(auth, 'time.api/add', 'POST', options, undefined, payload);
  try {
    if (!object(body) || body.status !== 'OK' || !object(body.time)) responseError();
    // The published create response is detailed. Retain only its UUID, never a raw body.
    return uuid(body.time.uuid);
  } catch {
    throw new XpmTimeProblem(
      'CREATE_UNCONFIRMED',
      'XPM did not return a usable create receipt. Reconcile before any further delivery.',
      502,
      0,
      'uncertain',
    );
  }
}

export async function readTime(
  authInput: TimeAuth,
  timeUuidInput: string,
  options: ProviderOptions = {},
): Promise<RemoteTime> {
  const auth = validateAuth(authInput, []);
  if (
    !auth.scopes.includes('practicemanager.time') &&
    !auth.scopes.includes('practicemanager.time.read')
  )
    throw new XpmTimeProblem('GRANT', 'Practice Manager time-read permission is required.', 409);
  const timeUuid = uuid(timeUuidInput);
  const body = await request(auth, `time.api/get/${timeUuid}`, 'GET', options, TIME_FIELDS);
  return parse(() => {
    const value = envelope(body, 'time');
    if (!object(value) || !object(value.job) || !object(value.task) || !object(value.staff))
      responseError();
    keys(value, [
      'uuid',
      'job',
      'task',
      'staff',
      'date',
      'minutes',
      'note',
      'billable',
      'invoiceTaskUuid',
    ]);
    keys(value.job, ['id']);
    keys(value.task, ['uuid']);
    keys(value.staff, ['uuid']);
    if (uuid(value.uuid) !== timeUuid) responseError();
    // Published date-only time records use a naive midnight timestamp. Do not guess offset semantics.
    if (
      typeof value.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0{1,3})?$/.test(value.date)
    )
      responseError();
    const workDate = validWorkDate(value.date.slice(0, 10).replaceAll('-', ''));
    return {
      uuid: timeUuid,
      jobNumber: text(value.job.id, 128),
      taskUuid: uuid(value.task.uuid),
      staffUuid: uuid(value.staff.uuid),
      workDate,
      minutes: integer(value.minutes, 1, 1440),
      note: text(value.note, 2000, true),
      billable: bool(value.billable),
      invoiceTaskUuid:
        value.invoiceTaskUuid === undefined || value.invoiceTaskUuid === ''
          ? null
          : uuid(value.invoiceTaskUuid),
    };
  });
}
