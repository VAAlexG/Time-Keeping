import { z } from 'zod';
import type {
  CataloguePreview,
  CatalogueReconciliation,
} from '../server/xpm-catalogue/runtime-types';
import type { CatalogueReview } from './xpm-catalogue-reconciliation';
import { xpmRequest } from './xpm-runtime-api';

export type DeferredClient = NonNullable<CataloguePreview['deferredClients']>[number];

/** Always use the whole saved review, regardless of the current page or filter. */
export function deferrableClients(
  run: CatalogueReview,
  plan: CatalogueReconciliation,
  now = Date.now(),
): DeferredClient[] {
  if (
    !['staged', 'reviewed'].includes(run.state) ||
    run.baseGeneration !== 0 ||
    !run.resolvedCount ||
    run.jobCount ||
    run.clientCount !== plan.items.length ||
    run.id !== plan.runId ||
    run.reviewRevision !== plan.reviewRevision ||
    plan.expiresAt <= now
  )
    return [];
  const remaining: DeferredClient[] = [];
  for (const row of plan.items) {
    if (row.kind !== 'client') return [];
    if (row.category === 'reviewed' || row.category === 'existing') {
      if (!row.decision) return [];
      continue;
    }
    // A stale proposal or a broken link must be reviewed, never silently set aside.
    if (row.decision || row.category === 'parent_pending') return [];
    remaining.push({ xpmUuid: row.xpmUuid, name: row.data.name });
  }
  return remaining.length <= 200 && remaining.length + run.resolvedCount === run.clientCount
    ? remaining
    : [];
}

const count = z.number().int().nonnegative();
const previewSchema = z.object({
  runId: z.uuid(),
  tenantId: z.uuid(),
  generation: count,
  localRevision: count,
  reviewRevision: count,
  counts: z.object({
    clientsCreated: count,
    clientsUpdated: count,
    jobsCreated: count,
    jobsUpdated: count,
    clientsArchived: z.literal(0),
    jobsArchived: z.literal(0),
  }),
  unmappedLocalClients: count,
  unmappedLocalJobs: count,
  deferredClients: z
    .array(z.object({ xpmUuid: z.guid(), name: z.string() }))
    .max(200)
    .optional(),
  visibleClientCount: count.optional(),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  confirmation: z.string().trim().min(1),
  expiresAt: count,
});

export async function requestCataloguePreview({
  run,
  plan,
  csrf,
  deferRemaining,
  request = xpmRequest,
}: {
  run: CatalogueReview;
  plan: CatalogueReconciliation;
  csrf: string;
  deferRemaining: boolean;
  request?: typeof xpmRequest;
}): Promise<CataloguePreview> {
  const deferred = deferRemaining ? deferrableClients(run, plan) : [];
  const reviewed = plan.counts.client.existing + plan.counts.client.reviewed;
  const jobs = plan.counts.job.existing + plan.counts.job.reviewed;
  if (
    (deferRemaining && !deferred.length) ||
    !reviewed ||
    reviewed + deferred.length !== run.clientCount ||
    jobs !== run.jobCount ||
    plan.expiresAt <= Date.now() ||
    plan.runId !== run.id ||
    plan.reviewRevision !== run.reviewRevision
  )
    throw new Error('Check the remaining decisions and refresh the saved review.');

  const result = previewSchema.safeParse(
    await request(`/api/xpm-catalogue/runs/${run.id}/preview`, csrf, {
      expectedReviewRevision: run.reviewRevision,
      ...(deferRemaining ? { deferredClientUuids: deferred.map((row) => row.xpmUuid) } : {}),
    }),
  );
  const error =
    'The preview does not match this review. Refresh the saved review before switching.';
  if (!result.success) throw new Error(error);
  const preview = result.data;
  const hold = deferRemaining ? ` HOLD ${deferred.length}` : '';
  const returned = new Map(preview.deferredClients?.map((row) => [row.xpmUuid, row.name]));
  const creates = plan.items.filter((item) => item.decision?.action === 'create');
  if (
    preview.runId !== run.id ||
    preview.tenantId !== run.tenantId ||
    preview.generation !== run.baseGeneration ||
    preview.reviewRevision !== run.reviewRevision ||
    preview.confirmation !==
      `PROMOTE XPM ${run.tenantId}${hold} ${preview.previewHash.slice(0, 12).toUpperCase()}` ||
    preview.localRevision !== plan.localRevision ||
    preview.expiresAt <= Date.now() ||
    preview.expiresAt > plan.expiresAt ||
    preview.unmappedLocalClients !== plan.unmappedLocalClients ||
    preview.unmappedLocalJobs !== plan.unmappedLocalJobs ||
    preview.counts.clientsCreated !== creates.filter((row) => row.kind === 'client').length ||
    preview.counts.jobsCreated !== creates.filter((row) => row.kind === 'job').length ||
    preview.counts.clientsUpdated + preview.counts.clientsCreated !== reviewed ||
    preview.counts.jobsCreated + preview.counts.jobsUpdated !== jobs ||
    (deferRemaining && preview.visibleClientCount !== reviewed) ||
    (!deferRemaining && preview.visibleClientCount !== undefined) ||
    (preview.deferredClients?.length ?? 0) !== deferred.length ||
    deferred.some((row) => returned.get(row.xpmUuid) !== row.name)
  )
    throw new Error(error);
  return preview;
}
