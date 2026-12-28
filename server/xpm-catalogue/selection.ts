import type { Client, Job } from '../types';
import { requireUuid, XpmProblem } from '../xpm/types';
import { catalogueSource } from './source';

/** Filter before display limits; preserved historical rows do not become new-work options. */
export async function getXpmCatalogueSelection(
  db: D1Database,
  input: { search?: string; clientId?: string; allowedClientIds?: string[] } = {},
) {
  const state = await catalogueSource(db);
  if (state.source === 'legacy') {
    if (input.allowedClientIds)
      throw new XpmProblem('GROUP_CHANGED', 'Refresh the active client catalogue.', 409);
    return null;
  }
  if (!state.tenant_id || !state.active_run_id)
    throw new XpmProblem('CATALOGUE_STATE', 'The active catalogue generation is unavailable.', 503);
  const search = input.search ?? '';
  if (typeof search !== 'string' || search.length > 240)
    throw new XpmProblem('CATALOGUE_INPUT', 'Search is too long.', 400);
  const clientId = input.clientId ? requireUuid(input.clientId) : null;
  const allowed = input.allowedClientIds ? JSON.stringify(input.allowedClientIds) : null;
  const [clients, jobs] = await Promise.all([
    db
      .prepare(
        `SELECT c.id,c.external_id AS externalId,c.source,c.name,c.client_code AS clientCode,c.export_code AS exportCode,
      c.manager_name AS managerName,c.partner_name AS partnerName,c.active,c.synced_at AS syncedAt
      FROM clients c JOIN xpm_catalogue_client_links l ON l.client_id=c.id
      WHERE l.tenant_id=? AND l.last_seen_run_id=? AND c.active=1
      AND (?3 IS NULL OR c.id IN (SELECT value FROM json_each(?3)))
      AND (instr(lower(c.name),lower(?))>0 OR instr(lower(COALESCE(c.client_code,'')),lower(?))>0 OR instr(lower(COALESCE(c.export_code,'')),lower(?))>0)
      ORDER BY c.name COLLATE NOCASE,c.id LIMIT 2000`,
      )
      .bind(state.tenant_id, state.active_run_id, allowed, search, search, search)
      .all<Omit<Client, 'active' | 'syncedAt'> & { active: number; syncedAt: number }>(),
    db
      .prepare(
        `SELECT j.id,j.external_id AS externalId,j.client_id AS clientId,j.source,j.name,j.job_code AS jobCode,j.status,j.active,j.default_billable AS defaultBillable,j.synced_at AS syncedAt
      FROM jobs j JOIN xpm_catalogue_job_links l ON l.job_id=j.id
      JOIN xpm_catalogue_client_links c ON c.tenant_id=l.tenant_id AND c.client_uuid=l.client_uuid AND c.client_id=j.client_id
      WHERE l.tenant_id=? AND l.last_seen_run_id=? AND c.last_seen_run_id=? AND j.active=1
      AND (?4 IS NULL OR j.client_id IN (SELECT value FROM json_each(?4)))
      AND (? IS NULL OR j.client_id=?) ORDER BY j.name COLLATE NOCASE,j.id LIMIT 5000`,
      )
      .bind(state.tenant_id, state.active_run_id, state.active_run_id, allowed, clientId, clientId)
      .all<
        Omit<Job, 'active' | 'defaultBillable' | 'syncedAt'> & {
          active: number;
          defaultBillable: number;
          syncedAt: number;
        }
      >(),
  ]);
  return {
    source: 'xpm' as const,
    tenantId: state.tenant_id,
    generation: state.generation,
    clients: clients.results.map((row) => ({
      ...row,
      active: Boolean(row.active),
      syncedAt: new Date(row.syncedAt).toISOString(),
    })),
    jobs: jobs.results.map((row) => ({
      ...row,
      active: Boolean(row.active),
      defaultBillable: Boolean(row.defaultBillable),
      syncedAt: new Date(row.syncedAt).toISOString(),
    })),
  };
}

/** For new or changed classification; historical unchanged entries must retain their references. */
export async function assertCurrentXpmSelection(
  db: D1Database,
  input: { clientId: string; jobId?: string | null },
) {
  const state = await catalogueSource(db);
  if (state.source === 'legacy') return null;
  const clientId = requireUuid(input.clientId),
    jobId = input.jobId ? requireUuid(input.jobId) : null;
  const valid = await db
    .prepare(
      `SELECT 1 AS ok FROM xpm_catalogue_client_links l JOIN clients c ON c.id=l.client_id
    WHERE l.tenant_id=? AND l.last_seen_run_id=? AND c.id=? AND c.active=1
    AND (? IS NULL OR EXISTS(SELECT 1 FROM xpm_catalogue_job_links jl JOIN jobs j ON j.id=jl.job_id
      WHERE jl.tenant_id=l.tenant_id AND jl.client_uuid=l.client_uuid AND jl.last_seen_run_id=?
      AND j.id=? AND j.client_id=c.id AND j.active=1))`,
    )
    .bind(state.tenant_id, state.active_run_id, clientId, jobId, state.active_run_id, jobId)
    .first();
  if (!valid)
    throw new XpmProblem(
      'CATALOGUE_SELECTION',
      'Choose a client and job from the current XPM catalogue.',
      409,
    );
  return {
    source: 'xpm' as const,
    tenantId: state.tenant_id!,
    generation: state.generation,
    runId: state.active_run_id!,
  };
}
