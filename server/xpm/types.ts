import { XpmReadProblem } from '../xpm-read/types';

export { record, requireAdmin, requireUuid, XpmReadProblem as XpmProblem } from '../xpm-read/types';
export type {
  PracticeChoice,
  ReadConnection as XpmConnection,
  TokenSet,
  XpmActor,
} from '../xpm-read/types';

/** Separate runtime grant and credentials; the original read proof stays narrow. */
export interface XpmEnv {
  DB: D1Database;
  XPM_ENABLED?: string;
  XPM_CLIENT_ID?: string;
  XPM_CLIENT_SECRET?: string;
  XPM_REDIRECT_URI?: string;
  XPM_TOKEN_KEY?: string;
}

export const XPM_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
  'practicemanager.staff.read',
  'practicemanager.time',
] as const;

export const REQUIRED_SCOPES = [
  'offline_access',
  'practicemanager.client.read',
  'practicemanager.job.read',
  'practicemanager.staff.read',
  'practicemanager.time',
] as const;

export function requireEnabled(env: XpmEnv): void {
  if (env.XPM_ENABLED !== 'true')
    throw new XpmReadProblem('DISABLED', 'The Practice Manager integration is disabled.', 503);
}

export function verifiedScopes(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > 2000)
    throw new XpmReadProblem('SCOPE', 'Xero did not confirm the required runtime grant.', 503);
  const scopes = [...new Set(value.split(/\s+/).filter(Boolean))].sort();
  if (
    REQUIRED_SCOPES.some((scope) => !scopes.includes(scope)) ||
    scopes.some((scope) => !(XPM_SCOPES as readonly string[]).includes(scope))
  )
    throw new XpmReadProblem(
      'SCOPE',
      'Reconnect the runtime app with the approved client, job, staff and time permissions. Accounting, HQ and broader Practice Manager permissions are not accepted.',
      503,
    );
  return scopes;
}
