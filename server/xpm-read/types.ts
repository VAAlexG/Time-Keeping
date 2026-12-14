export interface XpmReadEnv {
  DB: D1Database;
  /** Absent or any value other than "true" disables remote reads and OAuth. */
  XPM_READ_ENABLED?: string;
  XPM_READ_CLIENT_ID?: string;
  XPM_READ_CLIENT_SECRET?: string;
  XPM_READ_REDIRECT_URI?: string;
  XPM_READ_TOKEN_KEY?: string;
}

export interface XpmActor {
  id: string;
  email: string;
  role: string;
}

export const XPM_READ_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
] as const;
export const REQUIRED_SCOPES = [
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
] as const;

export class XpmReadProblem extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly retryAfterSeconds = 0,
  ) {
    super(message);
    this.name = 'XpmReadProblem';
  }
}

export function requireAdmin(actor: XpmActor): void {
  if (actor.role !== 'admin')
    throw new XpmReadProblem('FORBIDDEN', 'Administrator access is required.', 403);
}

export function requireEnabled(env: XpmReadEnv): void {
  if (env.XPM_READ_ENABLED !== 'true')
    throw new XpmReadProblem('DISABLED', 'The XPM read proof is disabled.', 503);
}

export function requireUuid(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  )
    throw new XpmReadProblem('IDENTIFIER', 'A valid connection or practice UUID is required.');
  return value.toLowerCase();
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function verifiedScopes(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > 2000)
    throw new XpmReadProblem('SCOPE', 'Xero did not confirm the required read scopes.', 503);
  const scopes = [...new Set(value.split(/\s+/).filter(Boolean))].sort();
  if (
    REQUIRED_SCOPES.some((scope) => !scopes.includes(scope)) ||
    scopes.some((scope) => !(XPM_READ_SCOPES as readonly string[]).includes(scope))
  )
    throw new XpmReadProblem(
      'SCOPE',
      'Only the requested Practice Manager client/job read scopes are permitted. Reconnect with the correct app permissions.',
      503,
    );
  return scopes;
}

export interface PracticeChoice {
  connectionId: string;
  tenantId: string;
  tenantName: string | null;
  tenantType: 'PRACTICEMANAGER';
}

export interface TokenSet {
  access_token: string;
  refresh_token: string;
  scope: string;
  scopeEvidence: 'token_response' | 'access_token_claim' | 'unchanged_refresh_grant';
}

export interface ReadConnection {
  id: number;
  tenant_id: string | null;
  tenant_name: string | null;
  connection_id: string | null;
  encrypted_tokens: string | null;
  scopes_json: string | null;
  expires_at: number;
  connected: number;
  reconnect_required: number;
  connection_revision: number;
  token_revision: number;
  refresh_lease_token: string | null;
  refresh_lease_until: number;
  throttle_until: number;
}
