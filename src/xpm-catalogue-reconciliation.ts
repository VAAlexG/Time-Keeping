import { z } from 'zod';
import type {
  CatalogueKind,
  CatalogueReconciliation,
  ReconciliationCategory,
  ReconciliationItem,
} from '../server/xpm-catalogue/runtime-types';
import { XpmApiError, xpmRequest } from './xpm-runtime-api';

const uuid = z.string().uuid();
const integer = z.number().int().nonnegative();
const category = z.enum(['existing', 'reviewed', 'suggested', 'new', 'conflict', 'parent_pending']);
const candidate = z.object({
  id: uuid,
  name: z.string().max(240),
  code: z.string().nullable(),
  clientId: uuid.nullable(),
  active: z.boolean(),
});
const counts = z.object({
  existing: integer,
  reviewed: integer,
  suggested: integer,
  new: integer,
  conflict: integer,
  parent_pending: integer,
});
const reconciliationSchema = z.object({
  runId: uuid,
  reviewRevision: integer,
  localRevision: integer,
  planHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: integer,
  batchSize: z.literal(200),
  counts: z.object({ client: counts, job: counts }),
  items: z
    .array(
      z.object({
        kind: z.enum(['client', 'job']),
        // XPM catalogue GUIDs can use non-RFC version and variant bits.
        xpmUuid: z.guid(),
        parentUuid: z.guid().nullable(),
        data: z.object({
          name: z.string().max(240),
          clientCode: z.string().nullable().optional(),
          jobNumber: z.string().optional(),
          clientName: z.string().optional(),
        }),
        category,
        reportLinkEligible: z.boolean().optional(),
        reason: z.string(),
        decision: z
          .object({ action: z.enum(['existing', 'link', 'create']), localId: uuid })
          .nullable(),
        match: candidate.nullable(),
        candidates: z.array(candidate).max(5),
        candidateCount: integer,
      }),
    )
    .max(20_000),
  unmappedLocalClients: integer,
  unmappedLocalJobs: integer,
});

export const catalogueReviewSchema = z.object({
  id: uuid,
  tenantId: uuid,
  connectionRevision: integer,
  baseGeneration: integer,
  state: z.enum(['running', 'staged', 'reviewed', 'applied', 'failed']),
  reviewRevision: integer,
  clientCount: integer,
  jobCount: integer,
  resolvedCount: integer,
  startedAt: integer,
  completedAt: integer.nullable(),
});
export type CatalogueReview = z.infer<typeof catalogueReviewSchema>;

function changed(message = 'The review changed. Refresh the review before continuing.'): never {
  throw new XpmApiError(message, 'RECONCILIATION_CHANGED', 409);
}

export function parseReconciliation(value: unknown): CatalogueReconciliation {
  const parsed = reconciliationSchema.safeParse(value);
  if (!parsed.success)
    changed('The reconciliation response could not be verified. Refresh the review.');
  const plan = parsed.data;
  const seen = new Set<string>();
  const actual = {
    client: { existing: 0, reviewed: 0, suggested: 0, new: 0, conflict: 0, parent_pending: 0 },
    job: { existing: 0, reviewed: 0, suggested: 0, new: 0, conflict: 0, parent_pending: 0 },
  };
  for (const row of plan.items) {
    const key = `${row.kind}:${row.xpmUuid}`;
    if (
      seen.has(key) ||
      row.candidateCount < row.candidates.length ||
      (row.kind === 'job' && !row.parentUuid) ||
      (row.category === 'suggested' && !row.match) ||
      (row.category === 'new' && row.match) ||
      (['suggested', 'new'].includes(row.category) &&
        row.decision &&
        row.decision.action !== 'create')
    )
      changed('The reconciliation response is incomplete. Refresh the review.');
    seen.add(key);
    actual[row.kind][row.category]++;
  }
  for (const kind of ['client', 'job'] as const) {
    for (const name of Object.keys(actual[kind]) as ReconciliationCategory[]) {
      if (actual[kind][name] !== plan.counts[kind][name])
        changed('The reconciliation counts do not match the records. Refresh the review.');
    }
  }
  return plan;
}

export async function readReconciliation(
  csrf: string,
  runId: string,
  request: typeof xpmRequest = xpmRequest,
) {
  const plan = parseReconciliation(
    await request(`/api/xpm-catalogue/runs/${encodeURIComponent(runId)}/reconciliation`, csrf),
  );
  if (plan.runId !== runId) changed();
  return plan;
}

export type ReconciliationFilter = 'all' | 'suggested' | 'new' | 'needs_review' | 'reviewed';
export function filterReconciliation(
  plan: CatalogueReconciliation,
  kind: CatalogueKind,
  filter: ReconciliationFilter,
  search = '',
) {
  const query = search.trim().toLocaleLowerCase();
  return plan.items.filter((row) => {
    if (row.kind !== kind) return false;
    if (
      filter !== 'all' &&
      !(filter === 'needs_review'
        ? ['conflict', 'parent_pending'].includes(row.category)
        : filter === 'reviewed'
          ? ['existing', 'reviewed'].includes(row.category)
          : row.category === filter)
    )
      return false;
    return (
      !query ||
      [
        row.data.name,
        row.data.clientName,
        row.data.clientCode,
        row.data.jobNumber,
        row.match?.name,
        row.match?.code,
        row.xpmUuid,
      ].some((text) => text?.toLocaleLowerCase().includes(query))
    );
  });
}

export const reconciliationLabels: Record<ReconciliationCategory, string> = {
  existing: 'Already linked',
  reviewed: 'Reviewed',
  suggested: 'Suggested match',
  new: 'New record',
  conflict: 'Needs review',
  parent_pending: 'Review client first',
};

export function eligibleReportClient(row: ReconciliationItem): row is ReconciliationItem & {
  match: NonNullable<ReconciliationItem['match']>;
} {
  return (
    row.kind === 'client' &&
    row.category === 'suggested' &&
    row.reportLinkEligible === true &&
    row.decision === null &&
    row.match?.active === true &&
    row.match.clientId === null
  );
}

/** A deliberate action covers the original selection only; each mutation is sent once. */
export async function saveReconciliationGroup({
  initialPlan,
  kind,
  action,
  reportClientUuids,
  createClientUuids,
  csrf,
  request = xpmRequest,
  isCurrent = () => true,
  clock = Date.now,
  onProgress,
}: {
  initialPlan: CatalogueReconciliation;
  kind: CatalogueKind;
  action: 'link' | 'create' | 'link-clients';
  reportClientUuids?: readonly string[];
  createClientUuids?: readonly string[];
  csrf: string;
  request?: typeof xpmRequest;
  isCurrent?: () => boolean;
  clock?: () => number;
  onProgress?: (savedCount: number, totalCount: number) => void;
}) {
  let plan = parseReconciliation(initialPlan);
  const reporting = action === 'link-clients';
  const selected = createClientUuids !== undefined;
  const requested = new Set(selected ? createClientUuids : reportClientUuids);
  if (
    (reportClientUuids !== undefined && !reporting) ||
    (selected &&
      (action !== 'create' ||
        kind !== 'client' ||
        !requested.size ||
        requested.size !== createClientUuids.length))
  )
    changed('Choose the new clients again from the current review.');
  if (
    reporting &&
    (kind !== 'client' || !requested.size || requested.size !== reportClientUuids?.length)
  )
    changed('Choose the client links again from the current preview.');
  const chosenCategory = action === 'create' ? 'new' : 'suggested';
  const chosen = plan.items
    .filter((row) =>
      reporting
        ? requested.has(row.xpmUuid) && eligibleReportClient(row)
        : row.kind === kind &&
          row.category === chosenCategory &&
          (!selected || requested.has(row.xpmUuid)),
    )
    .map((row) => ({
      xpmUuid: row.xpmUuid,
      localId: row.match?.id ?? null,
      reservedId: row.decision?.localId ?? null,
    }));
  if (selected && chosen.length !== requested.size)
    changed('Some selected clients are no longer new. Refresh the review.');
  if (
    reporting &&
    (chosen.length !== requested.size ||
      new Set(chosen.map((row) => row.localId)).size !== chosen.length)
  )
    changed('Some selected clients no longer have a unique match. Refresh the review.');
  let savedCount = 0;
  let run: CatalogueReview | null = null;
  const current = () => {
    if (!isCurrent())
      changed('The selected practice or page changed. Refresh this review before continuing.');
    if (plan.expiresAt <= clock())
      changed('This saved review has expired. Fetch clients and jobs again.');
  };
  current();
  onProgress?.(0, chosen.length);
  while (savedCount < chosen.length) {
    current();
    const rows = new Map(
      plan.items.filter((row) => row.kind === kind).map((row) => [row.xpmUuid, row]),
    );
    // Never extend the approved cohort with suggestions that appear after the click.
    for (const selected of chosen.slice(savedCount)) {
      const row = rows.get(selected.xpmUuid);
      if (
        !row ||
        row.category !== chosenCategory ||
        (reporting && !eligibleReportClient(row)) ||
        (row.decision?.localId ?? null) !== selected.reservedId ||
        (row.match?.id ?? null) !== selected.localId
      )
        changed('One of the selected records now needs a different decision. Refresh the review.');
    }
    const batch = chosen.slice(savedCount, savedCount + plan.batchSize);
    const endpoint = reporting ? 'link-clients' : 'reconcile';
    const result = await request(`/api/xpm-catalogue/runs/${plan.runId}/${endpoint}`, csrf, {
      planHash: plan.planHash,
      expectedReviewRevision: plan.reviewRevision,
      expectedLocalRevision: plan.localRevision,
      ...(reporting ? {} : { kind, action }),
      xpmUuids: batch.map((row) => row.xpmUuid),
    });
    const parsed = z.object({ run: catalogueReviewSchema, savedCount: integer }).safeParse(result);
    if (
      !parsed.success ||
      parsed.data.savedCount !== batch.length ||
      parsed.data.run.id !== plan.runId ||
      parsed.data.run.reviewRevision !== plan.reviewRevision + 1
    )
      changed('The saved decisions could not be verified. Refresh the review before continuing.');
    run = parsed.data.run;
    savedCount += parsed.data.savedCount;
    current();
    const next = await readReconciliation(csrf, plan.runId, request);
    if (
      next.reviewRevision !== run.reviewRevision ||
      next.localRevision !== plan.localRevision + (reporting ? 1 : 0)
    )
      changed();
    const acknowledged = new Map(
      next.items.filter((row) => row.kind === kind).map((row) => [row.xpmUuid, row]),
    );
    for (const selected of batch) {
      const row = acknowledged.get(selected.xpmUuid);
      if (
        !row?.decision ||
        !['reviewed', 'existing'].includes(row.category) ||
        (reporting && (row.category !== 'existing' || row.decision.action !== 'existing')) ||
        (action === 'create'
          ? row.decision.action !== 'create' ||
            (selected.reservedId !== null && row.decision.localId !== selected.reservedId)
          : row.decision.action === 'create' || row.decision.localId !== selected.localId)
      )
        changed('A saved mapping now needs review. Refresh the review before continuing.');
    }
    plan = next;
    current();
    onProgress?.(savedCount, chosen.length);
  }
  return { plan, run, savedCount };
}

export function parentDecision(plan: CatalogueReconciliation, item: ReconciliationItem) {
  return item.kind === 'job'
    ? (plan.items.find(
        (row) =>
          row.kind === 'client' &&
          row.xpmUuid === item.parentUuid &&
          ['existing', 'reviewed'].includes(row.category),
      )?.decision ?? null)
    : null;
}

export function mappingCandidates<T extends { id: string; clientId?: string | null }>(
  plan: CatalogueReconciliation,
  item: ReconciliationItem,
  candidates: readonly T[],
) {
  const parent = parentDecision(plan, item);
  return candidates.filter(
    (candidate, index) =>
      candidates.findIndex((row) => row.id === candidate.id) === index &&
      (item.kind === 'client' || (parent !== null && candidate.clientId === parent.localId)),
  );
}
