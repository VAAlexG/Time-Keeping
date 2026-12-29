import { requireUuid, verifiedScopes, XpmProblem } from '../xpm/types';
import type { CatalogueEnv, CataloguePreview, CatalogueRun } from './runtime-types';

type DeferredClient = NonNullable<CataloguePreview['deferredClients']>[number];

export function readOnlyGrant(scopesJson: string | null | undefined) {
  if (!scopesJson) return false;
  try {
    const scopes: unknown = JSON.parse(scopesJson);
    if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === 'string')) return false;
    verifiedScopes(scopes.join(' '), true);
    return true;
  } catch {
    return false;
  }
}

function normalizeIds(value: unknown) {
  if (Array.isArray(value) && value.length > 0 && value.length <= 200) {
    const ids = Array.from(value, requireUuid).sort();
    if (new Set(ids).size === ids.length) return ids;
  }
  throw new XpmProblem(
    'CATALOGUE_INPUT',
    'Choose between 1 and 200 distinct clients to hold.',
    400,
  );
}

/** The explicit list is the entire complement of the decisions. No implicit skips, including
 * previously linked clients that might have disappeared from the current XPM snapshot. */
export async function deferredPlan(
  env: CatalogueEnv,
  run: CatalogueRun,
  ids: unknown,
  now: number,
) {
  const deferredClientUuids = normalizeIds(ids);
  const visibleClientCount = run.client_count - deferredClientUuids.length;
  if (run.job_count !== 0 || visibleClientCount <= 0)
    throw new XpmProblem(
      'CATALOGUE_UNRESOLVED',
      'Holding clients requires a catalogue with no jobs and at least one approved client.',
      409,
    );
  const { results: deferredClients } = await env.DB.prepare(
    `SELECT i.xpm_uuid AS xpmUuid, json_extract(i.data_json,'$.name') AS name
     FROM xpm_catalogue_items i LEFT JOIN xpm_catalogue_decisions d USING(run_id, kind, xpm_uuid)
     WHERE i.run_id=? AND i.kind='client' AND d.local_id IS NULL ORDER BY i.xpm_uuid LIMIT 201`,
  )
    .bind(run.id)
    .all<DeferredClient>();
  if (
    deferredClients.length !== deferredClientUuids.length ||
    deferredClients.some((row, n) => row.xpmUuid !== deferredClientUuids[n] || !row.name)
  )
    throw new XpmProblem(
      'CATALOGUE_UNRESOLVED',
      'Choose exactly the remaining undecided clients, or complete their review.',
      409,
    );

  // Repeat the eligibility check inside both write transactions. Item contents are immutable,
  // so exact cardinalities plus the undecided set protect against an intervening removal.
  const sql = `EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy'
      AND generation=0 AND tenant_id IS NULL AND active_run_id IS NULL AND promotion_run_id IS NULL
      AND collection_run_id IS NULL AND collection_lease_until<=?)
    AND EXISTS(SELECT 1 FROM xpm_time_control WHERE id=1 AND paused=1)
    AND EXISTS(SELECT 1 FROM xpm_catalogue_runs r WHERE r.id=?
      AND r.tenant_id=? AND r.connection_id=? AND r.connection_revision=? AND r.base_generation=0
      AND r.state IN ('staged','reviewed') AND r.snapshot_sha256=? AND r.completed_at=?
      AND r.client_count=? AND r.job_count=0
      AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_runs newer
        WHERE newer.tenant_id=r.tenant_id AND newer.connection_id=r.connection_id
          AND newer.connection_revision=r.connection_revision AND newer.base_generation=r.base_generation
          AND newer.state IN ('staged','reviewed') AND
          (newer.started_at>r.started_at OR (newer.started_at=r.started_at AND newer.rowid>r.rowid))))
    AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_items WHERE run_id=? AND kind='job')
    AND (SELECT COUNT(*) FROM xpm_catalogue_items WHERE run_id=?)=?
    AND (SELECT COUNT(*) FROM xpm_catalogue_decisions WHERE run_id=?)=?
    AND (SELECT COUNT(*) FROM json_each(?) h CROSS JOIN xpm_catalogue_items i
        ON i.run_id=? AND i.kind='client' AND i.xpm_uuid=h.value
        LEFT JOIN xpm_catalogue_decisions d USING(run_id,kind,xpm_uuid)
        WHERE d.local_id IS NULL)=?
    AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_job_links)
    AND (SELECT COUNT(*) FROM xpm_catalogue_client_links)=
        (SELECT COUNT(*) FROM xpm_catalogue_decisions WHERE run_id=? AND action='existing')
    AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_client_links l
      WHERE l.tenant_id<>? OR NOT EXISTS(SELECT 1 FROM xpm_catalogue_decisions d
        WHERE d.run_id=? AND d.kind='client' AND d.xpm_uuid=l.client_uuid
        AND d.local_id=l.client_id AND d.action='existing'))`;
  const values = [
    now,
    run.id,
    run.tenant_id,
    run.connection_id,
    run.connection_revision,
    run.snapshot_sha256,
    run.completed_at,
    run.client_count,
    run.id,
    run.id,
    run.client_count,
    run.id,
    visibleClientCount,
    JSON.stringify(deferredClientUuids),
    run.id,
    deferredClients.length,
    run.id,
    run.tenant_id,
    run.id,
  ];
  const row = await env.DB.prepare(`SELECT scopes_json FROM xpm_connection WHERE id=1 AND ${sql}`)
    .bind(...values)
    .first<{ scopes_json: string }>();
  if (!row || !readOnlyGrant(row.scopes_json))
    throw new XpmProblem(
      'CATALOGUE_CONFLICT',
      'Use the latest read-only review, with time delivery paused and every established link retained.',
      409,
    );
  return {
    preview: { deferredClients, visibleClientCount },
    audit: { deferredClientUuids, visibleClientCount },
    sql: `${sql} AND EXISTS(SELECT 1 FROM xpm_connection WHERE id=1 AND scopes_json=?)`,
    values: [...values, row.scopes_json],
  };
}

export type DeferredPlan = Awaited<ReturnType<typeof deferredPlan>>;
