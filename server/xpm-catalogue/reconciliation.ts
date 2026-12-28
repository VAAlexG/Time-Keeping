import { sha256 } from '../xero/crypto';
import { requireUuid, type XpmActor, XpmProblem } from '../xpm/types';
import {
  commitReportLinks,
  editableCatalogueRun,
  reportLinksEnabled,
  saveCatalogueMappings,
} from './runtime';
import { readBulkCreateFingerprint } from './reconciliation-review';
import type {
  CatalogueEnv,
  CatalogueKind,
  CatalogueReconciliation,
  LinkClientsInput,
  MappingInput,
  ReconcileCatalogueInput,
  ReconciliationCandidate,
  ReconciliationCategory,
  ReconciliationItem,
} from './runtime-types';

const SNAPSHOT_AGE = 24 * 60 * 60_000;
const MAX_STAGED_ITEMS = 20_000;
const MAX_LOCAL_ITEMS = 20_000;
const MAX_SIMILARITY_POOL = 200;
const MAX_SIMILARITY_COMPARISONS = 1_000_000;
const BATCH_SIZE = 200;
const categories: ReconciliationCategory[] = [
  'existing',
  'reviewed',
  'suggested',
  'new',
  'conflict',
  'parent_pending',
];

interface StagedRow {
  kind: CatalogueKind;
  xpm_uuid: string;
  parent_uuid: string | null;
  data_json: string;
  action: 'existing' | 'link' | 'create' | null;
  local_id: string | null;
  local_fingerprint: string | null;
}
interface LocalRow {
  kind: CatalogueKind;
  id: string;
  name: string;
  code: string | null;
  clientId: string | null;
  active: number;
  externalId: string;
  exportCode?: string | null;
  fingerprint: string;
  tenantId: string | null;
  xpmUuid: string | null;
  parentUuid: string | null;
}
interface ContextRow {
  reviewRevision: number;
  state: string;
  localRevision: number;
  generation: number;
  source: string;
  catalogueTenant: string | null;
  tenantId: string | null;
  connectionId: string | null;
  connectionRevision: number;
  connected: number;
  reconnectRequired: number;
}

function problem(code: string, message: string, status = 409): never {
  throw new XpmProblem(code, message, status);
}
function requireRevision(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    problem('CATALOGUE_INPUT', 'Use the current reconciliation revisions.', 400);
}

function chargeCandidates(budget: { comparisons: number }, count: number) {
  budget.comparisons += count;
  if (budget.comparisons > MAX_SIMILARITY_COMPARISONS)
    problem(
      'CATALOGUE_RECONCILIATION_LIMIT',
      'The complete candidate review exceeded its bounded workload. No new-record conclusions were saved.',
      422,
    );
}

/** Case and whitespace differences are suggestion hints, never persisted as identity. */
function normalized(value: string | null | undefined) {
  return (value ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}
function compactName(value: string) {
  return normalized(value).replace(/[^\p{L}\p{N}]/gu, '');
}
const companyWords = new Set(['pty', 'ltd', 'limited', 'company', 'co', 'the']);
function nameTokens(value: string) {
  return [...new Set(normalized(value).match(/[\p{L}\p{N}]+/gu) ?? [])].sort();
}
function coreName(value: string) {
  const tokens = nameTokens(value);
  const meaningful = tokens.filter((token) => !companyWords.has(token));
  return (meaningful.length ? meaningful : tokens).join(' ');
}
function add<T>(index: Map<string, T[]>, key: string, value: T) {
  if (!key) return;
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}
function unique(rows: readonly LocalRow[]) {
  return [...new Map(rows.map((row) => [row.id, row])).values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}
function candidate(row: LocalRow): ReconciliationCandidate {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    clientId: row.clientId,
    active: row.active === 1,
  };
}

/** Bounded one-edit typo hint. Its result can only cause manual review. */
function oneEditApart(left: string, right: string) {
  if (Math.abs(left.length - right.length) > 1) return false;
  if (left === right) return true;
  let a = 0,
    b = 0,
    changes = 0;
  while (a < left.length && b < right.length) {
    if (left[a] === right[b]) {
      a++;
      b++;
    } else {
      if (++changes > 1) return false;
      if (left.length > right.length) a++;
      else if (right.length > left.length) b++;
      else {
        a++;
        b++;
      }
    }
  }
  return changes + Number(a < left.length || b < right.length) <= 1;
}

class LocalIndex {
  byId = new Map<string, LocalRow>();
  byName = new Map<string, LocalRow[]>();
  byCode = new Map<string, LocalRow[]>();
  byExternal = new Map<string, LocalRow[]>();
  byIdentity = new Map<string, LocalRow[]>();
  byCore = new Map<string, LocalRow[]>();
  byTypo = new Map<string, LocalRow[]>();

  constructor(readonly rows: LocalRow[]) {
    for (const row of rows) {
      this.byId.set(row.id, row);
      add(this.byName, normalized(row.name), row);
      add(this.byCode, normalized(row.code), row);
      add(this.byExternal, row.externalId, row);
      if (row.tenantId && row.xpmUuid) add(this.byIdentity, `${row.tenantId}:${row.xpmUuid}`, row);
      add(this.byCore, coreName(row.name), row);
      const compact = compactName(row.name);
      if (compact.length >= 6) {
        add(this.byTypo, `p:${compact.slice(0, 3)}:${compact.length}`, row);
        add(this.byTypo, `s:${compact.slice(-3)}:${compact.length}`, row);
      }
    }
  }

  similar(name: string, parentId: string | null, budget: { comparisons: number }) {
    const withinParent = (row: LocalRow) => !parentId || row.clientId === parentId;
    const core = this.byCore.get(coreName(name)) ?? [];
    const compact = compactName(name);
    const sources =
      compact.length < 6
        ? []
        : [-1, 0, 1].flatMap((offset) => [
            this.byTypo.get(`p:${compact.slice(0, 3)}:${compact.length + offset}`) ?? [],
            this.byTypo.get(`s:${compact.slice(-3)}:${compact.length + offset}`) ?? [],
          ]);
    chargeCandidates(budget, core.length + sources.reduce((sum, rows) => sum + rows.length, 0));
    const direct = core.filter(withinParent);
    const pool = unique(sources.flat()).filter(withinParent);
    // A large possible set is explicitly manual, never silently truncated into "new".
    if (pool.length > MAX_SIMILARITY_POOL) return unique([...direct, ...pool]);
    return unique([
      ...direct,
      ...pool.filter((row) => oneEditApart(compact, compactName(row.name))),
    ]);
  }
}

function emptyCounts() {
  return Object.fromEntries(categories.map((category) => [category, 0])) as Record<
    ReconciliationCategory,
    number
  >;
}

/** A read-only analysis of complete bounded inventories, in a single D1 read batch. */
export async function catalogueReconciliation(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  now = Date.now(),
): Promise<CatalogueReconciliation> {
  return (await analyzeInventory(env, actor, id, now)).plan;
}

// Keep connection details and local fingerprints on the server.
async function analyzeInventory(env: CatalogueEnv, actor: XpmActor, id: string, now: number) {
  const run = await editableCatalogueRun(env, actor, id, now);
  const snapshot = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.review_revision AS reviewRevision,r.state,c.local_revision AS localRevision,
      c.generation,c.source,c.tenant_id AS catalogueTenant,x.tenant_id AS tenantId,
      x.connection_id AS connectionId,x.connection_revision AS connectionRevision,x.connected,
      x.reconnect_required AS reconnectRequired
      FROM xpm_catalogue_runs r JOIN xpm_catalogue_control c ON c.id=1
      JOIN xpm_connection x ON x.id=1 WHERE r.id=?`,
    ).bind(run.id),
    env.DB.prepare(
      `SELECT i.kind,i.xpm_uuid,i.parent_uuid,i.data_json,d.action,d.local_id,d.local_fingerprint
      FROM xpm_catalogue_items i LEFT JOIN xpm_catalogue_decisions d USING(run_id,kind,xpm_uuid)
      WHERE i.run_id=? ORDER BY i.kind,i.xpm_uuid LIMIT ?`,
    ).bind(run.id, MAX_STAGED_ITEMS + 1),
    env.DB.prepare(
      `SELECT 'client' AS kind,c.id,c.name,c.client_code AS code,NULL AS clientId,c.active,
      c.external_id AS externalId,c.export_code AS exportCode,
      json_array(c.id,c.external_id,c.source,c.name,c.client_code,c.export_code,c.active) AS fingerprint,
      l.tenant_id AS tenantId,l.client_uuid AS xpmUuid,NULL AS parentUuid
      FROM clients c LEFT JOIN xpm_catalogue_client_links l ON l.client_id=c.id
      ORDER BY c.id LIMIT ?`,
    ).bind(MAX_LOCAL_ITEMS + 1),
    env.DB.prepare(
      `SELECT 'job' AS kind,j.id,j.name,j.job_code AS code,j.client_id AS clientId,j.active,
      j.external_id AS externalId,
      json_array(j.id,j.external_id,j.source,j.client_id,j.name,j.job_code,j.status,j.active) AS fingerprint,
      l.tenant_id AS tenantId,l.job_uuid AS xpmUuid,l.client_uuid AS parentUuid
      FROM jobs j LEFT JOIN xpm_catalogue_job_links l ON l.job_id=j.id
      ORDER BY j.id LIMIT ?`,
    ).bind(MAX_LOCAL_ITEMS + 1),
  ]);
  const context = snapshot[0].results[0] as unknown as ContextRow | undefined;
  if (
    !context ||
    !['staged', 'reviewed'].includes(context.state) ||
    context.reviewRevision !== run.review_revision ||
    context.generation !== run.base_generation ||
    (context.source !== 'legacy' && context.catalogueTenant !== run.tenant_id) ||
    context.connected !== 1 ||
    context.reconnectRequired !== 0 ||
    context.tenantId !== run.tenant_id ||
    context.connectionId !== run.connection_id ||
    context.connectionRevision !== run.connection_revision
  )
    problem(
      'CATALOGUE_REVIEW_CHANGED',
      'The catalogue changed during analysis. Refresh reconciliation.',
    );
  const staged = snapshot[1].results as unknown as StagedRow[];
  const clients = snapshot[2].results as unknown as LocalRow[];
  const jobs = snapshot[3].results as unknown as LocalRow[];
  if (staged.length > MAX_STAGED_ITEMS || clients.length + jobs.length > MAX_LOCAL_ITEMS)
    problem(
      'CATALOGUE_RECONCILIATION_LIMIT',
      'Bulk reconciliation requires a complete inventory within 20,000 staged and 20,000 local records. Nothing was classified from a partial inventory.',
      422,
    );
  if (
    staged.filter((row) => row.kind === 'client').length !== run.client_count ||
    staged.filter((row) => row.kind === 'job').length !== run.job_count
  )
    problem('CATALOGUE_STATE', 'The complete staged inventory could not be verified.');
  const indexes = { client: new LocalIndex(clients), job: new LocalIndex(jobs) };
  const reserved = {
    client: new Map<string, string>(),
    job: new Map<string, string>(),
  };
  const remoteNames = new Map<string, number>();
  const remoteCodes = new Map<string, number>();
  const data = new Map<string, ReconciliationItem['data']>();
  for (const row of staged) {
    const value = JSON.parse(row.data_json) as ReconciliationItem['data'];
    data.set(`${row.kind}:${row.xpm_uuid}`, value);
    if (row.local_id) reserved[row.kind].set(row.local_id, row.xpm_uuid);
    const nameKey = `${row.kind}:${row.parent_uuid ?? ''}:${normalized(value.name)}`;
    remoteNames.set(nameKey, (remoteNames.get(nameKey) ?? 0) + 1);
    const code = normalized(row.kind === 'client' ? value.clientCode : value.jobNumber);
    if (code) {
      const codeKey = `${row.kind}:${row.kind === 'job' ? row.parent_uuid : ''}:${code}`;
      remoteCodes.set(codeKey, (remoteCodes.get(codeKey) ?? 0) + 1);
    }
  }
  const clientReviews = new Map<string, ReconciliationItem>();
  const budget = { comparisons: 0 };
  const items: ReconciliationItem[] = staged.map((row) => {
    const value = data.get(`${row.kind}:${row.xpm_uuid}`)!;
    const index = indexes[row.kind];
    const externalId = `xpm:${run.tenant_id}:${row.kind}:${row.xpm_uuid}`;
    const parent = row.parent_uuid ? clientReviews.get(row.parent_uuid) : null;
    const parentReady =
      parent?.decision && (parent.category === 'existing' || parent.category === 'reviewed');
    const parentId = parentReady ? parent.decision!.localId : null;
    const decision =
      row.action && row.local_id ? { action: row.action, localId: row.local_id } : null;
    const base: ReconciliationItem = {
      kind: row.kind,
      xpmUuid: row.xpm_uuid,
      parentUuid: row.parent_uuid,
      data: value,
      category: 'new',
      reason: '',
      decision,
      match: null,
      candidates: [],
      candidateCount: 0,
    };
    const finish = (
      category: ReconciliationCategory,
      reason: string,
      choices: readonly LocalRow[] = [],
      match: LocalRow | null = null,
    ) => {
      const all = unique(choices);
      const result: ReconciliationItem = {
        ...base,
        category,
        reason,
        match: match ? candidate(match) : null,
        candidates: all.slice(0, 5).map(candidate),
        candidateCount: all.length,
      };
      if (row.kind === 'client') clientReviews.set(row.xpm_uuid, result);
      return result;
    };
    const unavailable = (local: LocalRow) => {
      const owner = reserved[row.kind].get(local.id);
      return (
        (owner !== undefined && owner !== row.xpm_uuid) ||
        (local.tenantId !== null &&
          (local.tenantId !== run.tenant_id || local.xpmUuid !== row.xpm_uuid)) ||
        (local.externalId.startsWith('xpm:') && local.externalId !== externalId) ||
        (row.kind === 'job' &&
          (local.clientId !== parentId ||
            (local.parentUuid !== null && local.parentUuid !== row.parent_uuid)))
      );
    };

    let staleBulkCreate = false;
    if (decision) {
      const local = index.byId.get(decision.localId);
      if (decision.action === 'create') {
        const marker = readBulkCreateFingerprint(row.local_fingerprint);
        if (row.local_fingerprint !== null && !marker)
          return finish(
            'conflict',
            'The saved creation review is invalid. Review this record again.',
          );
        staleBulkCreate =
          marker !== null &&
          (marker.localRevision !== context.localRevision ||
            marker.parentLocalId !== parentId ||
            (row.kind === 'job' && !parentReady));
        if (local || index.byExternal.has(externalId))
          return finish(
            'conflict',
            'The reserved new record or Practice Manager identity already exists locally.',
            local ? [local] : index.byExternal.get(externalId),
          );
        if (!staleBulkCreate) {
          if (row.kind === 'job' && !parentReady)
            return finish(
              'parent_pending',
              'Review this job’s client before confirming its mapping.',
            );
          return finish('reviewed', 'The new local record has already been explicitly approved.');
        }
      } else {
        if (row.kind === 'job' && !parentReady)
          return finish(
            'parent_pending',
            'Review this job’s client before confirming its mapping.',
          );
        if (
          !local ||
          local.fingerprint !== row.local_fingerprint ||
          unavailable(local) ||
          (decision.action === 'existing' &&
            (local.tenantId !== run.tenant_id || local.xpmUuid !== row.xpm_uuid))
        )
          return finish(
            'conflict',
            'The saved mapping changed, is unavailable, or belongs to another client. Review it again.',
            local ? [local] : [],
          );
        return finish(
          decision.action === 'existing' ? 'existing' : 'reviewed',
          decision.action === 'existing'
            ? 'The established Practice Manager identity is retained.'
            : 'The explicit existing-record mapping is retained.',
          [local],
          local,
        );
      }
    }
    if (row.kind === 'job' && !parentReady)
      return finish(
        'parent_pending',
        'Approve or review the client first; jobs are matched within that client.',
      );

    const identityMatches = unique([
      ...(index.byIdentity.get(`${run.tenant_id}:${row.xpm_uuid}`) ?? []),
      ...(index.byExternal.get(externalId) ?? []),
    ]);
    if (identityMatches.length) {
      if (
        identityMatches.length === 1 &&
        !unavailable(identityMatches[0]) &&
        identityMatches[0].active === 1 &&
        identityMatches[0].tenantId === run.tenant_id &&
        identityMatches[0].xpmUuid === row.xpm_uuid
      )
        return finish(
          'suggested',
          'An established Practice Manager identity can be reused.',
          identityMatches,
          identityMatches[0],
        );
      return finish(
        'conflict',
        'A local Practice Manager identity needs explicit review before it can be reused.',
        identityMatches,
      );
    }

    const remoteCode = normalized(row.kind === 'client' ? value.clientCode : value.jobNumber);
    const inParent = (local: LocalRow) => row.kind === 'client' || local.clientId === parentId;
    const allNames = index.byName.get(normalized(value.name)) ?? [];
    const allCodes = remoteCode ? (index.byCode.get(remoteCode) ?? []) : [];
    chargeCandidates(budget, allNames.length + allCodes.length);
    const names = allNames.filter(inParent);
    const codes = allCodes.filter(inParent);
    const exact = unique([...names, ...codes]);
    const nameKey = `${row.kind}:${row.parent_uuid ?? ''}:${normalized(value.name)}`;
    const codeKey = `${row.kind}:${row.kind === 'job' ? row.parent_uuid : ''}:${remoteCode}`;
    const duplicateName = (remoteNames.get(nameKey) ?? 0) > 1;
    const duplicateCode = remoteCode && (remoteCodes.get(codeKey) ?? 0) > 1;

    if (duplicateCode || (duplicateName && !(row.kind === 'job' && codes.length === 1)))
      return finish(
        'conflict',
        'Multiple staged records share this name or code. Review them separately.',
        exact,
      );
    if (exact.length > 1)
      return finish(
        'conflict',
        'Several existing records or conflicting name/code matches need review.',
        exact,
      );
    if (exact.length === 1) {
      const local = exact[0];
      if (unavailable(local))
        return finish(
          'conflict',
          'This existing record is already reserved, belongs to another identity, or has a different client.',
          exact,
        );
      if (local.active !== 1)
        return finish(
          'conflict',
          'An inactive existing record matches. Review it explicitly before reuse.',
          exact,
        );
      if (row.kind === 'client' && names.length !== 1)
        return finish(
          'conflict',
          'The client code matches but the name differs. Review the client identity.',
          exact,
        );
      if (row.kind === 'job' && codes.length === 1)
        return finish(
          'suggested',
          'Unique exact job number within the reviewed client; approval is required.',
          exact,
          local,
        );
      if (remoteCode && normalized(local.code) && remoteCode !== normalized(local.code))
        return finish(
          'conflict',
          'The exact name has a different non-empty code. Review before linking.',
          exact,
        );
      return finish(
        'suggested',
        'Unique exact name after case and whitespace normalization; approval is required.',
        exact,
        local,
      );
    }
    if (row.kind === 'job' && allCodes.length)
      return finish(
        'conflict',
        'This job number appears under a different client. Jobs are never reparented automatically.',
        allCodes,
      );
    const similar = index.similar(value.name, row.kind === 'job' ? parentId : null, budget);
    if (similar.length)
      return finish(
        'conflict',
        'Similar existing names need manual review before creating a record.',
        similar,
      );
    return finish(
      'new',
      staleBulkCreate
        ? 'The inventory or reviewed parent changed. No candidate was found; confirm creation again.'
        : 'No identity, exact name/code, or similar-name candidate was found in the complete inventory.',
    );
  });

  // Names and codes can point different staged identities at one local row.
  const claims = new Map<string, ReconciliationItem[]>();
  for (const item of items)
    if (item.category === 'suggested' && item.match)
      add(claims, `${item.kind}:${item.match.id}`, item);
  for (const contenders of claims.values())
    if (contenders.length > 1)
      for (const item of contenders) {
        item.category = 'conflict';
        item.reason =
          'More than one staged record would claim this existing record. Review them separately.';
        item.match = null;
      }
  // Reporting links immediately establish durable identities. Existing mappings,
  // stale create decisions and mismatched export codes stay in the ordinary review.
  for (const item of items) {
    if (item.kind !== 'client' || item.category !== 'suggested' || item.decision || !item.match)
      continue;
    const local = indexes.client.byId.get(item.match.id);
    if (
      !local ||
      local.active !== 1 ||
      local.tenantId !== null ||
      local.xpmUuid !== null ||
      normalized(local.name) !== normalized(item.data.name)
    )
      continue;
    const remoteExport = normalized(item.data.exportCode),
      localExport = normalized(local.exportCode);
    if (remoteExport && localExport && remoteExport !== localExport) continue;
    item.reportLinkEligible = true;
  }
  const counts = { client: emptyCounts(), job: emptyCounts() };
  for (const item of items) counts[item.kind][item.category]++;
  const planHash = await sha256(
    JSON.stringify({
      schemaVersion: 1,
      runId: run.id,
      tenantId: run.tenant_id,
      connectionId: run.connection_id,
      connectionRevision: run.connection_revision,
      generation: run.base_generation,
      snapshotSha256: run.snapshot_sha256,
      reviewRevision: run.review_revision,
      localRevision: context.localRevision,
      items,
    }),
  );
  const plan: CatalogueReconciliation = {
    runId: run.id,
    reviewRevision: run.review_revision,
    localRevision: context.localRevision,
    planHash,
    expiresAt: run.completed_at! + SNAPSHOT_AGE,
    batchSize: BATCH_SIZE,
    counts,
    items,
    unmappedLocalClients: clients.filter((row) => !reserved.client.has(row.id)).length,
    unmappedLocalJobs: jobs.filter((row) => !reserved.job.has(row.id)).length,
  };
  return { run, plan, locals: indexes.client.byId };
}

async function checkedSelection(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  input: LinkClientsInput,
  now: number,
) {
  requireRevision(input.expectedReviewRevision);
  requireRevision(input.expectedLocalRevision);
  if (
    !/^[a-f0-9]{64}$/.test(input.planHash) ||
    !Array.isArray(input.xpmUuids) ||
    !input.xpmUuids.length ||
    input.xpmUuids.length > BATCH_SIZE
  )
    problem(
      'CATALOGUE_INPUT',
      'Approve between 1 and 200 records from the current reconciliation.',
      400,
    );
  const ids = input.xpmUuids.map(requireUuid);
  if (new Set(ids).size !== ids.length)
    problem('CATALOGUE_INPUT', 'A reconciliation record was selected twice.', 400);
  const { run, plan, locals } = await analyzeInventory(env, actor, id, now);
  if (
    plan.planHash !== input.planHash ||
    plan.reviewRevision !== input.expectedReviewRevision ||
    plan.localRevision !== input.expectedLocalRevision
  )
    problem(
      'CATALOGUE_RECONCILIATION_CHANGED',
      'The reconciliation changed. Refresh it before approving records.',
    );
  const rows = new Map(plan.items.map((item) => [`${item.kind}:${item.xpmUuid}`, item]));
  return { ids, run, plan, locals, rows };
}

/** Establish existing client identities without creating or publishing a catalogue. */
export async function linkClientsForReports(
  env: CatalogueEnv,
  actor: XpmActor,
  url: string,
  id: string,
  input: LinkClientsInput,
  now = Date.now(),
) {
  if (!reportLinksEnabled(env, url))
    problem('CATALOGUE_LINKS_DISABLED', 'Direct client linking is unavailable here.', 403);
  const { ids, run, plan, rows, locals } = await checkedSelection(env, actor, id, input, now);
  const links = ids.map((uuid) => {
    const item = rows.get(`client:${uuid}`);
    const local = item?.match && locals.get(item.match.id);
    if (!item?.reportLinkEligible || item.category !== 'suggested' || item.decision || !local)
      problem(
        'CATALOGUE_RECONCILIATION_CHANGED',
        'Choose only fresh, exact matches to active clients. Review other clients separately.',
      );
    return { uuid, localId: local.id, fingerprint: local.fingerprint };
  });
  const updated = await commitReportLinks(
    env,
    actor,
    url,
    run,
    plan.localRevision,
    plan.planHash,
    links,
    now,
  );
  return { run: updated, savedCount: links.length };
}

/** Saves at most 200 explicit approved suggestions. The catalogue itself is still untouched. */
export async function reconcileCatalogue(
  env: CatalogueEnv,
  actor: XpmActor,
  id: string,
  input: ReconcileCatalogueInput,
  now = Date.now(),
) {
  if (!['client', 'job'].includes(input.kind) || !['link', 'create'].includes(input.action))
    problem('CATALOGUE_INPUT', 'Choose a valid reconciliation action.', 400);
  const { ids, plan, rows } = await checkedSelection(env, actor, id, input, now);
  const createParents = new Map<string, string | null>();
  const mappings: MappingInput[] = ids.map((uuid) => {
    const item = rows.get(`${input.kind}:${uuid}`);
    if (!item || item.category !== (input.action === 'link' ? 'suggested' : 'new'))
      problem(
        'CATALOGUE_RECONCILIATION_CHANGED',
        'A selected record is no longer eligible for this bulk action. Review it again.',
      );
    if (input.action === 'link') {
      if (!item.match) problem('CATALOGUE_STATE', 'The suggested existing record is unavailable.');
      return { kind: item.kind, xpmUuid: uuid, action: 'link', localId: item.match.id };
    }
    const parent = item.parentUuid ? rows.get(`client:${item.parentUuid}`) : null;
    if (item.kind === 'job' && !parent?.decision)
      problem(
        'CATALOGUE_MAPPING_CONFLICT',
        'Confirm this job’s client before approving a new job.',
      );
    createParents.set(`${item.kind}:${uuid}`, parent?.decision?.localId ?? null);
    return { kind: item.kind, xpmUuid: uuid, action: 'create' };
  });
  const run = await saveCatalogueMappings(
    env,
    actor,
    id,
    { expectedReviewRevision: plan.reviewRevision, mappings },
    now,
    { localRevision: plan.localRevision, createParents },
  );
  return { run, savedCount: mappings.length };
}
