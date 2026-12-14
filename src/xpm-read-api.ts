import { z } from 'zod';
import {
  xpmReadProofSchema,
  xpmReadScopes,
  xpmReadStatusSchema,
  type XpmPracticeSelection,
  type XpmProofRequest,
} from './xpm-read-contracts';

export const xpmReadRoutes = {
  status: '/api/xpm-read/status',
  connect: '/api/xpm-read/oauth/start',
  practice: '/api/xpm-read/practice',
  proof: '/api/xpm-read/proof',
  disconnect: '/api/xpm-read/disconnect',
} as const;

const problems: Record<string, string> = {
  DISABLED: 'Connection checks are turned off. Ask the app administrator to enable this setup.',
  CONFIGURATION: 'The app connection settings need attention before you can continue.',
  RECONNECT: 'Xero could not renew this connection. Connect with Xero again.',
  TOKEN_STORAGE: 'The saved connection cannot be opened. Connect with Xero again.',
  TOKEN_RESPONSE: 'Xero did not complete the connection. Check status before connecting again.',
  SCOPE:
    'The connection permissions do not match this read-only step. Ask the app administrator to review the app permissions before reconnecting.',
  NO_PRACTICE:
    'No Practice Manager practice was available. Check your Xero account and its permission to connect apps, then connect again.',
  OAUTH_STATE: 'This sign-in expired or has already been used. Start a new connection with Xero.',
  OAUTH_CODE: 'Xero sign-in did not complete. Start a new connection with Xero.',
  CONSENT_DECLINED: 'Xero access was not granted. Connect again when you are ready.',
  PENDING_SELECTION:
    'This practice selection expired or is no longer available. Refresh status and start a new connection if needed.',
  CONNECTION_CHANGED:
    'The connection changed. Refresh status and confirm the current practice before continuing.',
  PRACTICE_REVOKED:
    'Xero no longer lists the selected practice connection. Connect with Xero again.',
  CONFIRM_PRACTICE: 'Enter the exact practice UUID shown for your selected practice.',
  PRACTICE: 'Choose a practice from the current Xero sign-in.',
  RATE_LIMIT:
    'Xero has asked us to wait. Refresh status after the retry time before checking again.',
  REFRESH_BUSY: 'Another request is renewing the connection. Wait briefly, then refresh status.',
  PROJECTION:
    'Xero returned more detail than this check requests. No client or job details were saved. Ask the app administrator to review the response.',
  RESPONSE:
    'The response could not be verified. Refresh status; ask the app administrator to investigate if this continues.',
  RESPONSE_LIMIT:
    'The response exceeded this small access check. Ask the app administrator to review it.',
  XERO_HTTP:
    'Xero did not accept the read request. Check the selected practice and app permissions before trying again.',
  NETWORK:
    'The response could not be confirmed. Refresh status before trying the action again. If status still cannot load, reload the page and sign in again.',
  BUSY: 'Another setup action is still running. Please wait for its result.',
};

export function xpmProblemMessage(code: string, status = 0): string {
  if (status === 401) return 'Your session needs to be renewed. Reload the page and sign in again.';
  if (status === 403)
    return 'This action needs an administrator session and a current security token. Reload the page before trying again.';
  return Object.hasOwn(problems, code)
    ? problems[code]
    : 'The setup action could not be completed. Refresh status before trying again.';
}

export class XpmReadApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 0,
    public readonly retryAt = 0,
  ) {
    super(xpmProblemMessage(code, status));
  }
}

/** Never navigate to an arbitrary URL returned in a response. */
export function verifiedXpmAuthorisationUrl(value: string, appOrigin: string): string {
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
    const requested = url.searchParams.get('scope')!.split(/\s+/).filter(Boolean).sort();
    if (
      redirect.protocol !== 'https:' ||
      redirect.origin !== appOrigin ||
      redirect.pathname !== '/api/xpm-read/oauth/callback' ||
      redirect.search ||
      redirect.hash ||
      redirect.username ||
      redirect.password ||
      JSON.stringify(requested) !== JSON.stringify([...xpmReadScopes].sort()) ||
      url.searchParams.get('state')!.length > 200
    )
      throw new Error('request');
    return url.href;
  } catch {
    throw new XpmReadApiError('CONFIGURATION');
  }
}

function retryAt(response: Response): number {
  const header = response.headers.get('Retry-After');
  if (!header) return 0;
  const now = Date.now();
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(until) ? Math.max(now, Math.min(now + 86_400_000, until)) : 0;
}

export function createXpmReadApi(csrf: string, appOrigin: string, fetcher: typeof fetch = fetch) {
  let active = false;
  async function request<T>(
    path: (typeof xpmReadRoutes)[keyof typeof xpmReadRoutes],
    schema: z.ZodType<T>,
    body?: object,
  ): Promise<T> {
    if (active) throw new XpmReadApiError('BUSY');
    if (body && !csrf) throw new XpmReadApiError('SESSION', 401);
    active = true;
    try {
      const response = await fetcher(path, {
        method: body ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const failure = z.object({ code: z.string() }).safeParse(json);
        throw new XpmReadApiError(
          failure.success ? failure.data.code : response.status === 429 ? 'RATE_LIMIT' : 'FAILED',
          response.status,
          retryAt(response),
        );
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw new XpmReadApiError('RESPONSE');
      return parsed.data;
    } catch (error) {
      if (error instanceof XpmReadApiError) throw error;
      throw new XpmReadApiError('NETWORK');
    } finally {
      active = false;
    }
  }
  return {
    status: () => request(xpmReadRoutes.status, xpmReadStatusSchema),
    connect: async () => {
      const result = await request(
        xpmReadRoutes.connect,
        z.object({ authorisationUrl: z.string() }),
        {},
      );
      return verifiedXpmAuthorisationUrl(result.authorisationUrl, appOrigin);
    },
    selectPractice: (selection: XpmPracticeSelection) =>
      request(
        xpmReadRoutes.practice,
        z.object({ tenantId: z.string().uuid(), tenantType: z.literal('PRACTICEMANAGER') }),
        selection,
      ),
    proof: (selection: XpmProofRequest) =>
      request(xpmReadRoutes.proof, xpmReadProofSchema, selection),
    disconnect: () =>
      request(
        xpmReadRoutes.disconnect,
        z.object({ disconnected: z.literal(true), remoteConsentRevoked: z.literal(false) }),
        { confirmation: true },
      ),
  };
}
