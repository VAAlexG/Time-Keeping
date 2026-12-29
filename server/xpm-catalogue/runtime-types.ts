import type { XpmEnv } from '../xpm/types';

export interface CatalogueEnv extends XpmEnv {
  /** Default off, independent of connection availability. */
  XPM_CATALOGUE_ENABLED?: string;
}
export type CatalogueKind = 'client' | 'job';
export interface CatalogueControl {
  id: number;
  source: 'legacy' | 'xpm';
  tenant_id: string | null;
  generation: number;
  active_run_id: string | null;
  local_revision: number;
  collection_run_id: string | null;
  collection_lease_until: number;
  promotion_run_id: string | null;
}
export interface CatalogueRun {
  id: string;
  tenant_id: string;
  connection_id: string;
  connection_revision: number;
  base_generation: number;
  state: 'running' | 'staged' | 'reviewed' | 'applied' | 'failed';
  started_at: number;
  completed_at: number | null;
  snapshot_sha256: string | null;
  client_count: number;
  job_count: number;
  request_count: number;
  response_bytes: number;
  review_revision: number;
  preview_hash: string | null;
  preview_local_revision: number | null;
  preview_json: string | null;
  reviewed_at: number | null;
}
export interface MappingInput {
  kind: CatalogueKind;
  xpmUuid: string;
  action: 'link' | 'create';
  localId?: string;
}
export interface PromotionCounts {
  clientsCreated: number;
  clientsUpdated: number;
  jobsCreated: number;
  jobsUpdated: number;
  clientsArchived: 0;
  jobsArchived: 0;
}
export interface CataloguePreview {
  runId: string;
  tenantId: string;
  generation: number;
  localRevision: number;
  reviewRevision: number;
  counts: PromotionCounts;
  unmappedLocalClients: number;
  unmappedLocalJobs: number;
  /** Present only for an initial, client-only switch with explicit exclusions. */
  deferredClients?: { xpmUuid: string; name: string }[];
  visibleClientCount?: number;
  previewHash: string;
  confirmation: string;
  expiresAt: number;
}

export type ReconciliationCategory =
  'existing' | 'reviewed' | 'suggested' | 'new' | 'conflict' | 'parent_pending';

export interface ReconciliationCandidate {
  id: string;
  name: string;
  code: string | null;
  clientId: string | null;
  active: boolean;
}

export interface ReconciliationItem {
  kind: CatalogueKind;
  xpmUuid: string;
  parentUuid: string | null;
  data: {
    name: string;
    clientCode?: string | null;
    exportCode?: string | null;
    jobNumber?: string;
    clientName?: string;
  };
  /** A fresh exact suggestion can be established separately before source cutover. */
  reportLinkEligible?: boolean;
  category: ReconciliationCategory;
  reason: string;
  decision: { action: 'existing' | 'link' | 'create'; localId: string } | null;
  match: ReconciliationCandidate | null;
  /** At most five display candidates; candidateCount records the full count. */
  candidates: ReconciliationCandidate[];
  candidateCount: number;
}

export interface CatalogueReconciliation {
  runId: string;
  reviewRevision: number;
  localRevision: number;
  planHash: string;
  expiresAt: number;
  batchSize: 200;
  counts: Record<CatalogueKind, Record<ReconciliationCategory, number>>;
  items: ReconciliationItem[];
  /** Existing local rows without a saved mapping in this snapshot remain intact. */
  unmappedLocalClients: number;
  unmappedLocalJobs: number;
}

export interface LinkClientsInput {
  planHash: string;
  expectedReviewRevision: number;
  expectedLocalRevision: number;
  xpmUuids: string[];
}

export interface ReconcileCatalogueInput extends LinkClientsInput {
  kind: CatalogueKind;
  action: 'link' | 'create';
}
