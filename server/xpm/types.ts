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
  XPM_PILOT_TEAM?: string;
  XPM_CONSENT_RESET_ENABLED?: string;
  XPM_CATALOGUE_ENABLED?: string;
  XPM_TIME_ENABLED?: string;
  XPM_READ_ENABLED?: string;
  XERO_ENABLED?: string;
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

/** Summarise only known permission categories, never token values or provider text. */
function scopeSummary(value: unknown): string {
  if (value === undefined) return 'absent';
  if (typeof value !== 'string' || value.length > 2000) return 'malformed';
  const scopes = new Set(value.split(/\s+/).filter(Boolean));
  const requiredLabels = ['offline', 'client', 'job', 'staff', 'time'];
  const missing = REQUIRED_SCOPES.flatMap((scope, index) =>
    scopes.has(scope) ? [] : [requiredLabels[index]],
  );
  const extra = [...scopes].filter((scope) => !(XPM_SCOPES as readonly string[]).includes(scope));
  const groups = new Set<string>();
  for (const scope of extra) {
    if (scope === 'projects' || scope.startsWith('projects.')) groups.add('projects');
    else if (scope.startsWith('accounting.')) groups.add('accounting');
    else if (scope === 'practicemanager.time.read') groups.add('time-read');
    else if (scope === 'practicemanager' || scope.startsWith('practicemanager.')) groups.add('xpm');
    else groups.add('other');
  }
  const parts = [];
  if (missing.length) parts.push('missing', ...missing);
  if (groups.size) parts.push('extra', ...[...groups].sort());
  return parts.length ? parts.join('-') : 'ok';
}

export class XpmGrantScopeProblem extends XpmReadProblem {
  readonly outcome: string;

  constructor(response: unknown, claim: unknown, mismatch = false) {
    super('SCOPE', 'Xero did not confirm the exact approved runtime grant.', 503);
    this.outcome = mismatch
      ? 'scope-identity-mismatch'
      : `scope-response-${scopeSummary(response)}-claim-${scopeSummary(claim)}`;
  }
}
