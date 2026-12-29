import { z } from 'zod';
import { xpmReadScopes } from './xpm-read-contracts';

export const xpmRuntimeScopes = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
  'practicemanager.staff.read',
  'practicemanager.time',
] as const;
function exactRuntimeScopes(scopes: string[], readOnly: boolean) {
  return (
    JSON.stringify([...scopes].sort()) ===
    JSON.stringify([...(readOnly ? xpmReadScopes : xpmRuntimeScopes)].sort())
  );
}
function validReadGrant(scopes: string[]) {
  return (
    scopes.every((scope) => (xpmReadScopes as readonly string[]).includes(scope)) &&
    ['offline_access', 'practicemanager.client.read', 'practicemanager.job.read'].every((scope) =>
      scopes.includes(scope),
    )
  );
}
const uuid = z.string().uuid();
const integer = z.number().int().nonnegative();
export const runtimeStatusSchema = z
  .object({
    enabled: z.boolean(),
    configured: z.boolean(),
    resetConsentAvailable: z.boolean().optional(),
    readOnly: z.boolean(),
    automaticWrites: z.literal(false),
    purpose: z.enum(['catalogue-only', 'catalogue-and-reviewed-time']),
    allowedScopes: z.array(z.enum(xpmRuntimeScopes)),
    connection: z
      .object({
        connected: z.boolean(),
        reconnectRequired: z.boolean(),
        tenantId: uuid.nullable(),
        tenantName: z.string().nullable(),
        connectionId: uuid.nullable(),
        tenantType: z.literal('PRACTICEMANAGER').nullable(),
        revision: integer,
        grantedScopes: z.array(z.enum(xpmRuntimeScopes)),
        throttleUntil: integer,
      })
      .nullable(),
    pending: z
      .array(
        z.object({
          pendingId: uuid,
          expiresAt: integer,
          choices: z
            .array(
              z.object({
                connectionId: uuid,
                tenantId: uuid,
                tenantName: z.string().nullable(),
                tenantType: z.literal('PRACTICEMANAGER'),
              }),
            )
            .max(1000),
        }),
      )
      .max(10),
  })
  .refine(
    (data) =>
      data.readOnly === (data.purpose === 'catalogue-only') &&
      exactRuntimeScopes(data.allowedScopes, data.readOnly) &&
      (!data.readOnly ||
        (!data.resetConsentAvailable &&
          (!data.connection?.connected ||
            data.connection.reconnectRequired ||
            validReadGrant(data.connection.grantedScopes)))),
    { message: 'The connection settings do not match the requested permissions.' },
  );
export type XpmRuntimeStatus = z.infer<typeof runtimeStatusSchema>;

export class XpmApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number,
    public readonly retryAt = 0,
  ) {
    super(message);
  }
}

/** Mutations are deliberate single requests; ambiguous results are never automatically retried. */
export async function xpmRequest<T>(
  path: string,
  csrf: string,
  body?: unknown,
  method: 'POST' | 'PUT' = 'POST',
): Promise<T> {
  if (!/^\/api\/xpm(?:-catalogue|-time)?\//.test(path))
    throw new Error('Invalid integration route.');
  if (body !== undefined && !csrf)
    throw new XpmApiError('Reload the page to renew your session.', 'SESSION', 401);
  let response: Response;
  try {
    response = await fetch(path, {
      method: body === undefined ? 'GET' : method,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new XpmApiError(
      'The response was not received. Refresh status before taking another action; a send must not be repeated automatically.',
      'NETWORK',
      0,
    );
  }
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const failure = z
      .object({ error: z.string().max(1000).optional(), code: z.string().max(80).optional() })
      .safeParse(value);
    const retry = response.headers.get('Retry-After');
    const retryAt =
      retry && /^\d+$/.test(retry) ? Date.now() + Math.min(Number(retry), 86400) * 1000 : 0;
    throw new XpmApiError(
      failure.success && failure.data.error
        ? failure.data.error
        : 'The Practice Manager action could not be completed.',
      failure.success ? (failure.data.code ?? 'FAILED') : 'FAILED',
      response.status,
      retryAt,
    );
  }
  if (value === null)
    throw new XpmApiError(
      'The response could not be verified. Refresh status.',
      'RESPONSE',
      response.status,
    );
  return value as T;
}

export function verifiedRuntimeAuthorisationUrl(
  value: string,
  origin: string,
  readOnly = false,
): string {
  try {
    const url = new URL(value);
    const fields = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state'];
    if (
      url.origin !== 'https://login.xero.com' ||
      url.pathname !== '/identity/connect/authorize' ||
      url.username ||
      url.password ||
      url.hash ||
      fields.some(
        (key) => url.searchParams.getAll(key).length !== 1 || !url.searchParams.get(key),
      ) ||
      [...url.searchParams.keys()].some((key) => !fields.includes(key)) ||
      url.searchParams.get('response_type') !== 'code'
    )
      throw new Error('destination');
    const redirect = new URL(url.searchParams.get('redirect_uri')!);
    if (
      redirect.protocol !== 'https:' ||
      redirect.origin !== origin ||
      redirect.pathname !== '/api/xpm/oauth/callback' ||
      redirect.search ||
      redirect.hash ||
      redirect.username ||
      redirect.password ||
      url.searchParams.get('state')!.length > 200 ||
      !exactRuntimeScopes(url.searchParams.get('scope')!.split(/\s+/).filter(Boolean), readOnly)
    )
      throw new Error('grant');
    return url.href;
  } catch {
    throw new XpmApiError(
      'The runtime sign-in request could not be verified.',
      'CONFIGURATION',
      503,
    );
  }
}
