import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  CataloguePreview,
  CatalogueReconciliation,
  ReconciliationItem,
} from '../server/xpm-catalogue/runtime-types';
import { CataloguePreviewAction, CataloguePreviewSummary } from '../src/XpmCatalogueSetup';
import { deferrableClients, requestCataloguePreview } from '../src/xpm-catalogue-preview';
import type { CatalogueReview } from '../src/xpm-catalogue-reconciliation';
import type { xpmRequest } from '../src/xpm-runtime-api';

const uuid = (i: number) => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000001`;
function review(undecided = 5) {
  const now = Date.now();
  const run: CatalogueReview = {
    id: uuid(900),
    tenantId: uuid(901),
    state: 'staged',
    baseGeneration: 0,
    connectionRevision: 3,
    reviewRevision: 4,
    clientCount: 342 + undecided,
    resolvedCount: 342,
    jobCount: 0,
    startedAt: now - 2000,
    completedAt: now - 1000,
  };
  const items = Array.from({ length: run.clientCount }, (_, i): ReconciliationItem => ({
    kind: 'client',
    parentUuid: null,
    xpmUuid: uuid(i).replace('-4000-8000-', '-e000-3000-'),
    data: { name: `Client ${i}` },
    category: i < 302 ? 'existing' : i < 342 ? 'reviewed' : i < 344 ? 'new' : 'conflict',
    decision: i < 342 ? { action: i < 302 ? 'existing' : 'create', localId: uuid(i) } : null,
    reason: '',
    match: null,
    candidates: [],
    candidateCount: 0,
  }));
  const none = { existing: 0, reviewed: 0, new: 0, conflict: 0, parent_pending: 0, suggested: 0 };
  const plan: CatalogueReconciliation = {
    runId: run.id,
    reviewRevision: run.reviewRevision,
    localRevision: 12,
    expiresAt: now + 3600000,
    planHash: 'a'.repeat(64),
    batchSize: 200,
    counts: {
      client: {
        ...none,
        existing: 302,
        reviewed: 40,
        new: Math.min(2, undecided),
        conflict: Math.max(0, undecided - 2),
      },
      job: none,
    },
    items,
    unmappedLocalClients: 7,
    unmappedLocalJobs: 21,
  };
  const deferred = items
    .slice(342)
    .map((item) => ({ xpmUuid: item.xpmUuid, name: item.data.name }));
  const preview: CataloguePreview = {
    runId: run.id,
    tenantId: run.tenantId,
    generation: run.baseGeneration,
    reviewRevision: run.reviewRevision,
    localRevision: plan.localRevision,
    expiresAt: now + 300000,
    previewHash: 'b'.repeat(64),
    confirmation: `PROMOTE XPM ${run.tenantId}${undecided ? ` HOLD ${undecided}` : ''} BBBBBBBBBBBB`,
    counts: {
      clientsUpdated: 302,
      clientsCreated: 40,
      jobsUpdated: 0,
      jobsCreated: 0,
      clientsArchived: 0,
      jobsArchived: 0,
    },
    unmappedLocalClients: 7,
    unmappedLocalJobs: 21,
    ...(undecided ? { deferredClients: [...deferred].reverse(), visibleClientCount: 342 } : {}),
  };
  const request = vi.fn().mockResolvedValue(preview);
  const send = (deferRemaining = true) =>
    requestCataloguePreview({
      run,
      plan,
      csrf: 'synthetic',
      deferRemaining,
      request: request as unknown as typeof xpmRequest,
    });
  return { run, plan, preview, deferred, request, send };
}

describe('Explicitly leaving clients for a later catalogue', () => {
  it('lists all pending names and XPM identifiers and requires a separate unchecked opt-in', () => {
    const { run, plan, deferred } = review();
    const render = (
      deferRemaining: boolean,
      disabled = false,
      remaining = deferrableClients(run, plan),
    ) =>
      renderToStaticMarkup(
        createElement(CataloguePreviewAction, {
          remaining,
          deferRemaining,
          reviewed: 342,
          complete: false,
          disabled,
          onChange: () => undefined,
          onPreview: () => undefined,
        }),
      );
    const html = render(false);
    expect(html).toContain('type="checkbox"');
    expect(html).not.toContain('checked=""');
    expect(html).toContain('Leave these 5 clients unresolved');
    for (const row of deferred) {
      expect(html).toContain(row.name);
      expect(html).toContain(row.xpmUuid);
    }
    expect(html).not.toContain('Client 341');
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(render(true)).not.toMatch(/<button[^>]*disabled/);
    expect(render(true, true)).toMatch(/<button[^>]*disabled/);
    expect(render(true, false, [])).not.toContain('type="checkbox"');
    expect(render(true, false, [])).toMatch(/<button[^>]*disabled/);
  });

  it('previews exactly the two new and three conflicting clients without saving any decisions', async () => {
    const { run, plan, deferred, request, send } = review();
    const before = structuredClone(plan);
    await expect(send(false)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    const preview = await send();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/xpm-catalogue/runs/${run.id}/preview`,
      'synthetic',
      {
        expectedReviewRevision: run.reviewRevision,
        deferredClientUuids: deferred.map((row) => row.xpmUuid),
      },
    );
    expect(plan).toEqual(before);
    const html = renderToStaticMarkup(createElement(CataloguePreviewSummary, { preview }));
    expect(html).toContain('342 clients · 0 jobs');
    expect(html).toContain('5 clients stay unresolved');
    expect(html).toContain('7 unmatched local clients and 21 existing jobs');
    expect(html).toContain('Nothing is sent to Xero');
    for (const row of deferred) {
      expect(html).toContain(row.name);
      expect(html).toContain(row.xpmUuid);
    }
  });

  it('omits deferrals entirely for the usual complete review', async () => {
    const { run, request, preview, send } = review(0);
    await expect(send()).rejects.toThrow();
    await expect(send(false)).resolves.toEqual(preview);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/xpm-catalogue/runs/${run.id}/preview`,
      'synthetic',
      {
        expectedReviewRevision: run.reviewRevision,
      },
    );
  });

  it('allows 1–200 undecided clients only in a current, initial, client-only review with valid approvals', () => {
    for (const n of [1, 200, 201]) {
      const { run, plan } = review(n);
      expect(deferrableClients(run, plan)).toHaveLength(n > 200 ? 0 : n);
    }
    const { run, plan } = review();
    for (const change of [
      { jobCount: 1 },
      { resolvedCount: 0 },
      { baseGeneration: 1 },
      { reviewRevision: 8 },
    ])
      expect(deferrableClients({ ...run, ...change }, plan)).toEqual([]);
    expect(deferrableClients(run, plan, plan.expiresAt)).toEqual([]);
    plan.items[0].category = 'conflict';
    expect(deferrableClients(run, plan)).toEqual([]);
    plan.items[0].category = 'existing';
    plan.items[342].decision = { action: 'create', localId: uuid(777) };
    expect(deferrableClients(run, plan)).toEqual([]);
  });

  it.each<[string, (preview: CataloguePreview) => void]>([
    [
      'missing held clients',
      (p) => {
        delete p.deferredClients;
      },
    ],
    [
      'changed identifier',
      (p) => {
        p.deferredClients![0].xpmUuid = uuid(222);
      },
    ],
    [
      'changed name',
      (p) => {
        p.deferredClients![0].name = 'Different';
      },
    ],
    [
      'duplicate client',
      (p) => {
        p.deferredClients![0] = p.deferredClients![1];
      },
    ],
    [
      'visible clients',
      (p) => {
        p.visibleClientCount = 347;
      },
    ],
    [
      'changed creations',
      (p) => {
        p.counts.clientsCreated++;
        p.counts.clientsUpdated--;
      },
    ],
    [
      'jobs',
      (p) => {
        p.counts.jobsUpdated++;
      },
    ],
    [
      'local clients',
      (p) => {
        p.unmappedLocalClients++;
      },
    ],
    [
      'local jobs',
      (p) => {
        p.unmappedLocalJobs++;
      },
    ],
    [
      'stale inventory',
      (p) => {
        p.localRevision++;
      },
    ],
    [
      'different review',
      (p) => {
        p.reviewRevision++;
      },
    ],
    [
      'expired preview',
      (p) => {
        p.expiresAt = Date.now();
      },
    ],
    [
      'confirmation without held count',
      (p) => {
        p.confirmation = p.confirmation.replace(' HOLD 5', '');
      },
    ],
  ])('withholds the switch when the preview differs by %s', async (_name, change) => {
    const { preview, request, send } = review();
    change(preview);
    await expect(send()).rejects.toThrow('does not match');
    expect(request).toHaveBeenCalledOnce();
  });
});
