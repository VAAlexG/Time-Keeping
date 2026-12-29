export interface XpmTimeEnv {
  DB: D1Database;
  XPM_TIME_ENABLED?: string;
  XPM_CATALOGUE_ONLY?: string;
}

export interface TimeActor {
  id: string;
  email: string;
  role: string;
}

/** Supplied only by the server's reviewed OAuth connection; never from request JSON. */
export interface TimeAuth {
  token: string;
  tenantId: string;
  tenantType: 'PRACTICEMANAGER';
  connectionId: string;
  connectionRevision: number;
  scopes: readonly string[];
}

export type TaskIdKind = 'job-task-instance' | 'generic-task';
export interface TimeStaff {
  uuid: string;
  name: string;
  email: string | null;
}
export interface JobTask {
  uuid: string;
  taskUuid: string;
  name: string;
  billable: boolean;
  completed: boolean;
}
export interface TimeJob {
  uuid: string;
  jobNumber: string;
  name: string;
  clientUuid: string;
  tasks: JobTask[];
}
export interface TimePayload {
  job: string;
  taskUuid: string;
  staffUuid: string;
  date: string;
  minutes: number;
  note: string;
}
export interface RemoteTime {
  uuid: string;
  jobNumber: string;
  taskUuid: string;
  staffUuid: string;
  workDate: string;
  minutes: number;
  note: string;
  billable: boolean;
  invoiceTaskUuid: string | null;
}
export interface ProviderOptions {
  fetcher?: typeof fetch;
  clock?: () => number;
}

export type DeliveryState =
  | 'queued'
  | 'leased'
  | 'sending'
  | 'awaiting_readback'
  | 'accepted'
  | 'uncertain'
  | 'blocked'
  | 'cancelled';

export class XpmTimeProblem extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly retryAfterSeconds = 0,
    public readonly writeOutcome: 'not_attempted' | 'uncertain' = 'not_attempted',
  ) {
    super(message);
    this.name = 'XpmTimeProblem';
  }
}

export const TIME_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
  'practicemanager.staff.read',
  'practicemanager.time.read',
  'practicemanager.time',
] as const;

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value))
    throw new XpmTimeProblem('IDENTIFIER', 'A valid UUID is required.');
  return value.toLowerCase();
}
export function text(value: unknown, maximum: number, empty = false): string {
  if (
    typeof value !== 'string' ||
    value.length > maximum ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return (code < 32 && ![9, 10, 13].includes(code)) || code === 127;
    }) ||
    (!empty && !value.trim())
  )
    throw new XpmTimeProblem('INPUT', 'A supported bounded text value is required.');
  return value;
}
export function integer(value: unknown, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum)
    throw new XpmTimeProblem('INPUT', 'A supported whole-number value is required.');
  return Number(value);
}
export function requireAdmin(actor: TimeActor): void {
  if (!object(actor) || actor.role !== 'admin')
    throw new XpmTimeProblem('FORBIDDEN', 'Administrator review is required.', 403);
  uuid(actor.id);
  text(actor.email, 320);
}
export function timeEnabled(env: XpmTimeEnv) {
  return (
    env.XPM_TIME_ENABLED === 'true' &&
    (env.XPM_CATALOGUE_ONLY === undefined || env.XPM_CATALOGUE_ONLY === 'false')
  );
}
export function requireEnabled(env: XpmTimeEnv): void {
  if (!timeEnabled(env))
    throw new XpmTimeProblem('DISABLED', 'Practice Manager time delivery is disabled.', 503);
}

export function validateAuth(input: TimeAuth, required: readonly string[]): TimeAuth {
  if (
    !object(input) ||
    input.tenantType !== 'PRACTICEMANAGER' ||
    typeof input.token !== 'string' ||
    input.token.length > 16384 ||
    !/^[a-z\d._~+/-]+=*$/i.test(input.token) ||
    !Array.isArray(input.scopes) ||
    input.scopes.length > 20 ||
    input.scopes.some((scope) => !(TIME_SCOPES as readonly unknown[]).includes(scope)) ||
    required.some((scope) => !input.scopes.includes(scope))
  )
    throw new XpmTimeProblem('GRANT', 'A verified Practice Manager grant is required.', 409);
  return {
    token: input.token,
    tenantId: uuid(input.tenantId),
    tenantType: 'PRACTICEMANAGER',
    connectionId: uuid(input.connectionId),
    connectionRevision: integer(input.connectionRevision),
    scopes: [...new Set(input.scopes)],
  };
}

export function validWorkDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value))
    throw new XpmTimeProblem('DATE', 'A valid YYYYMMDD work date is required.');
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso)
    throw new XpmTimeProblem('DATE', 'A real calendar work date is required.');
  return value;
}

export function validJobNumber(value: unknown): string {
  const number = text(value, 128);
  if (number !== number.trim() || number === '.' || number === '..' || /[\r\n\t\\/]/.test(number))
    throw new XpmTimeProblem('JOB', 'A supported canonical job number is required.');
  return number;
}

export function validatePayload(value: unknown): TimePayload {
  if (
    !object(value) ||
    Object.keys(value).some(
      (key) => !['job', 'taskUuid', 'staffUuid', 'date', 'minutes', 'note'].includes(key),
    )
  )
    throw new XpmTimeProblem('PAYLOAD', 'Only the reviewed XPM duration fields may be sent.');
  return {
    job: validJobNumber(value.job),
    taskUuid: uuid(value.taskUuid),
    staffUuid: uuid(value.staffUuid),
    date: validWorkDate(value.date),
    // Application policy: one reviewed local work date, no negative corrections.
    minutes: integer(value.minutes, 1, 1440),
    note: text(value.note, 2000, true),
  };
}
