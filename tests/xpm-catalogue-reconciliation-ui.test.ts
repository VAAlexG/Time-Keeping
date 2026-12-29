import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  CatalogueReconciliation,
  ReconcileCatalogueInput,
  ReconciliationCandidate,
  ReconciliationItem,
} from '../server/xpm-catalogue/runtime-types';
import { CatalogueReconciliationSummary, ClientReportLinks } from '../src/XpmCatalogueSetup';
import {
  eligibleReportClient,
  filterReconciliation,
  mappingCandidates,
  parseReconciliation,
  saveReconciliationGroup,
} from '../src/xpm-catalogue-reconciliation';
import { XpmApiError, type xpmRequest } from '../src/xpm-runtime-api';

const NOW = Date.parse('2026-12-16T00:00:00Z');
const RUN = '10000000-0000-4000-8000-000000000001';
const TENANT = '20000000-0000-4000-8000-000000000001';
const uuid = (number: number, prefix = '30000000') =>
  `${prefix}-0000-4000-8000-${String(number).padStart(12, '0')}`;
const candidate = (number: number, clientId: string | null = null): ReconciliationCandidate => ({
  id: uuid(number, '50000000'),
  name: `Existing record ${number}`,
  code: `CODE${number}`,
  clientId,
  active: true,
});
const item = (number: number, changes: Partial<ReconciliationItem> = {}): ReconciliationItem => ({
  kind: 'client',
  xpmUuid: uuid(number),
  parentUuid: null,
  data: { name: `New client ${number}`, clientCode: `C${number}` },
  category: 'new',
  reason: 'No existing match found.',
  decision: null,
  match: null,
  candidates: [],
  candidateCount: 0,
  ...changes,
});
function counted(plan: CatalogueReconciliation) {
  for (const kind of ['client', 'job'] as const) {
    plan.counts[kind] = {
      existing: 0,
      reviewed: 0,
      suggested: 0,
      new: 0,
      conflict: 0,
      parent_pending: 0,
    };
  }
  for (const row of plan.items) plan.counts[row.kind][row.category]++;
  return plan;
}
function plan(items: ReconciliationItem[]): CatalogueReconciliation {
  return counted({
    runId: RUN,
    reviewRevision: 0,
    localRevision: 7,
    planHash: 'a'.repeat(64),
    expiresAt: NOW + 86_400_000,
    batchSize: 200,
    counts: {
      client: {} as CatalogueReconciliation['counts']['client'],
      job: {} as CatalogueReconciliation['counts']['job'],
    },
    items,
    unmappedLocalClients: 21,
    unmappedLocalJobs: 4,
  });
}
function server(
  initial: CatalogueReconciliation,
  options: {
    afterSave?: (next: CatalogueReconciliation, call: number) => void;
    beforeRead?: (next: CatalogueReconciliation, call: number) => void;
    failMutation?: boolean;
  } = {},
) {
  const current = structuredClone(initial);
  const mutations: ReconcileCatalogueInput[] = [];
  let reads = 0;
  const request = vi.fn(async (_path: string, _csrf: string, value?: unknown) => {
    if (value === undefined) {
      options.beforeRead?.(current, ++reads);
      return structuredClone(counted(current));
    }
    const reporting = _path === `/api/xpm-catalogue/runs/${RUN}/link-clients`;
    const input = value as ReconcileCatalogueInput;
    mutations.push(structuredClone(input));
    if (options.failMutation)
      throw new XpmApiError('The response was not received. Refresh the review.', 'NETWORK', 0);
    for (const id of input.xpmUuids) {
      const row = current.items.find(
        (row) => row.kind === (reporting ? 'client' : input.kind) && row.xpmUuid === id,
      )!;
      row.decision = {
        action: reporting ? 'existing' : input.action,
        localId:
          reporting || input.action === 'link'
            ? row.match!.id
            : (row.decision?.localId ?? id.replace('30000000', '90000000')),
      };
      row.category = reporting ? 'existing' : 'reviewed';
      if (reporting) row.reportLinkEligible = false;
    }
    if (reporting) current.localRevision++;
    current.reviewRevision++;
    current.planHash = 'b'.repeat(63) + String(current.reviewRevision % 10);
    const run = {
      id: RUN,
      tenantId: TENANT,
      connectionRevision: 2,
      baseGeneration: 0,
      state: 'staged',
      reviewRevision: current.reviewRevision,
      clientCount: current.items.filter((row) => row.kind === 'client').length,
      jobCount: current.items.filter((row) => row.kind === 'job').length,
      resolvedCount: current.items.filter((row) => row.decision).length,
      startedAt: NOW - 1000,
      completedAt: NOW,
    };
    options.afterSave?.(current, mutations.length);
    return { run, savedCount: input.xpmUuids.length };
  });
  return { request: request as unknown as typeof xpmRequest, calls: request, mutations, current };
}
const save = (
  initialPlan: CatalogueReconciliation,
  request: typeof xpmRequest,
  changes: Partial<Parameters<typeof saveReconciliationGroup>[0]> = {},
) =>
  saveReconciliationGroup({
    initialPlan,
    kind: 'client',
    action: 'create',
    csrf: 'synthetic-csrf',
    clock: () => NOW,
    request,
    ...changes,
  });

describe('Choose new clients for the catalogue', () => {
  it('starts unchecked, excludes conflicts and jobs and limits each page to 50', () => {
    const initial = plan([
      ...Array.from({ length: 51 }, (_, i) => item(i + 1)),
      item(52, { category: 'conflict' }),
      item(53, { kind: 'job', parentUuid: uuid(1) }),
    ]);
    const html = renderToStaticMarkup(
      createElement(CatalogueReconciliationSummary, {
        plan: initial,
        kind: 'client',
        busy: false,
        canSave: true,
        onSelect: vi.fn(),
        onBulk: vi.fn(),
      }),
    );
    expect(html).toContain('Choose individual new clients (51)');
    expect(html).toContain('0 of 51 new clients selected across all pages');
    expect(html.match(/type="checkbox"/g)).toHaveLength(50);
    expect(html).not.toContain('checked=""');
    expect(html).toContain('Add New client 50 (30000000)');
    expect(html).not.toContain('Add New client 51');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Review selected new clients<\/button>/);
  });

  it('saves only 40 of 42 new clients while leaving 3 conflicts and 2 new clients undecided', async () => {
    const initial = plan([
      ...Array.from({ length: 42 }, (_, i) => item(i + 1)),
      ...[43, 44, 45].map((n) => item(n, { category: 'conflict' })),
    ]);
    const remote = server(initial);
    const ids = initial.items.slice(1, 41).map((row) => row.xpmUuid);
    const saved = await save(initial, remote.request, { createClientUuids: ids });
    expect(remote.mutations).toHaveLength(1);
    expect(remote.mutations[0]).toMatchObject({ kind: 'client', action: 'create', xpmUuids: ids });
    expect(saved.plan.counts.client).toMatchObject({ reviewed: 40, new: 2, conflict: 3 });
    expect(saved.plan.items.filter((row) => !row.decision).map((row) => row.xpmUuid)).toEqual(
      [1, 42, 43, 44, 45].map((n) => uuid(n)),
    );
  });

  it('never widens an invalid or empty selection to the full list', async () => {
    const initial = plan([
      item(1),
      item(2, { category: 'conflict' }),
      item(3, { kind: 'job', parentUuid: uuid(1) }),
    ]);
    const remote = server(initial);
    for (const ids of [[], [uuid(1), uuid(1)], [uuid(1), uuid(2)], [uuid(3)], [uuid(4)]])
      await expect(
        save(initial, remote.request, { createClientUuids: ids }),
      ).rejects.toBeInstanceOf(XpmApiError);
    for (const action of ['link', 'link-clients'] as const)
      await expect(
        save(initial, remote.request, { action, createClientUuids: [uuid(1)] }),
      ).rejects.toBeInstanceOf(XpmApiError);
    expect(remote.calls).not.toHaveBeenCalled();
  });

  it('keeps the original subset across pages and stops when a remaining record changes', async () => {
    const initial = plan(Array.from({ length: 203 }, (_, i) => item(i + 1)));
    const ids = initial.items.slice(1, 202).map((row) => row.xpmUuid);
    const remote = server(initial, {
      beforeRead(next) {
        next.items[201].category = 'conflict';
      },
    });
    await expect(save(initial, remote.request, { createClientUuids: ids })).rejects.toThrow(
      /different decision/,
    );
    expect(remote.mutations).toHaveLength(1);
    expect(remote.mutations[0].xpmUuids).toEqual(ids.slice(0, 200));
  });
});

describe('Link clients for reports', () => {
  const match = (n: number, changes: Partial<ReconciliationItem> = {}) =>
    item(n, {
      category: 'suggested',
      match: candidate(n),
      reportLinkEligible: true,
      ...changes,
    });
  const confirmed = (
    initial: CatalogueReconciliation,
    remote: ReturnType<typeof server>,
    ids = initial.items.filter(eligibleReportClient).map((row) => row.xpmUuid),
  ) => save(initial, remote.request, { action: 'link-clients', reportClientUuids: ids });

  it('previews only eligible pairs and keeps report confirmation separate from the catalogue switch', () => {
    const initial = plan([
      ...Array.from({ length: 51 }, (_, i) => match(i + 1)),
      match(70, { reportLinkEligible: false }),
      match(71, { reportLinkEligible: undefined }),
      match(72, { match: { ...candidate(72), active: false } }),
      match(73, { decision: { action: 'create', localId: candidate(73).id } }),
      match(74, { category: 'conflict' }),
      match(75, { kind: 'job', parentUuid: uuid(1) }),
      item(76),
    ]);
    const render = (disabled: boolean) =>
      renderToStaticMarkup(
        createElement(ClientReportLinks, { plan: initial, disabled, onLink: () => undefined }),
      );
    const html = render(false);
    for (const label of [
      'Link clients for reports',
      'Preview 51 exact client matches',
      '1–50 of 51 matches',
      'New client 50',
      'Existing record 50',
      '51 of 51 selected across all pages',
      'Confirm 51 client links for reports',
      'Jobs, time entries and Xero stay unchanged',
      'No clients will be created',
    ])
      expect(html).toContain(label);
    expect(html).toContain('Clear all selections');
    expect(html.match(/type="checkbox"/g)).toHaveLength(50);
    expect(html.match(/checked=""/g)).toHaveLength(50);
    expect(html).not.toContain('Existing record 51');
    expect(html).not.toContain('Create all new');
    expect(render(true)).toMatch(
      /<button[^>]*disabled=""[^>]*>Confirm 51 client links for reports<\/button>/,
    );
    expect(initial.items.filter(eligibleReportClient)).toHaveLength(51);
  });

  it('persists only selected matches across verified batches with fresh local and review revisions', async () => {
    const initial = plan([
      ...Array.from({ length: 202 }, (_, i) => match(i + 1)),
      match(203, { reportLinkEligible: false }),
    ]);
    initial.items[0].xpmUuid = 'aa000000-0000-0000-0000-000000000001';
    const remote = server(initial, {
      afterSave: (next, call) => {
        if (call === 1) next.items.at(-1)!.reportLinkEligible = true;
      },
    });
    const chosen = initial.items.slice(0, 201).map((row) => row.xpmUuid);
    const result = await confirmed(initial, remote, chosen);
    expect(remote.calls.mock.calls[0]).toEqual([
      `/api/xpm-catalogue/runs/${RUN}/link-clients`,
      'synthetic-csrf',
      {
        expectedReviewRevision: 0,
        expectedLocalRevision: 7,
        planHash: initial.planHash,
        xpmUuids: chosen.slice(0, 200),
      },
    ]);
    expect(remote.calls.mock.calls[2][2]).toEqual({
      expectedReviewRevision: 1,
      expectedLocalRevision: 8,
      planHash: 'b'.repeat(63) + '1',
      xpmUuids: chosen.slice(200),
    });
    expect(result.savedCount).toBe(201);
    expect(result.plan.counts.client.existing).toBe(201);
    expect(result.plan.counts.client.suggested).toBe(2);
    expect(result.plan.items.slice(-2).every((row) => !row.decision)).toBe(true);
    expect(initial.reviewRevision).toBe(0);
  });
  it('rejects ineligible, missing, repeated or competing selections before any mutation', async () => {
    const initial = plan([
      match(1),
      match(2, { match: candidate(1) }),
      match(3, { reportLinkEligible: false }),
    ]);
    const remote = server(initial);
    for (const ids of [[], [uuid(3)], [uuid(4)], [uuid(1), uuid(1)], [uuid(1), uuid(2)]]) {
      await expect(confirmed(initial, remote, ids)).rejects.toMatchObject({
        code: 'RECONCILIATION_CHANGED',
      });
    }
    expect(remote.calls).not.toHaveBeenCalled();
  });
  it.each(['eligible', 'acknowledgement', 'revision'])(
    'stops if the next %s check fails',
    async (field) => {
      const initial = plan(Array.from({ length: 201 }, (_, i) => match(i + 1)));
      const remote = server(initial, {
        afterSave: (next) => {
          if (field === 'eligible') next.items.at(-1)!.reportLinkEligible = false;
          if (field === 'acknowledgement') next.items[0].decision!.action = 'link';
          if (field === 'revision') next.localRevision++;
        },
      });
      await expect(confirmed(initial, remote)).rejects.toMatchObject({
        code: 'RECONCILIATION_CHANGED',
      });
      expect(remote.mutations).toHaveLength(1);
    },
  );
  it('never retries an uncertain report link mutation', async () => {
    const initial = plan([match(1)]);
    const remote = server(initial, { failMutation: true });
    await expect(confirmed(initial, remote)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(remote.calls).toHaveBeenCalledTimes(1);
  });
});

describe('whole-category reconciliation actions', () => {
  it('saves all 347 new clients across two verified batches, without including jobs or conflicts', async () => {
    const clients = Array.from({ length: 347 }, (_, index) => item(index + 1));
    const initial = plan([
      ...clients,
      item(348, { category: 'conflict', reason: 'Two possible existing records.' }),
      item(349, { kind: 'job', parentUuid: clients[0].xpmUuid, category: 'parent_pending' }),
    ]);
    const remote = server(initial);
    const progress = vi.fn();
    const result = await save(initial, remote.request, { onProgress: progress });
    expect(remote.mutations.map((input) => input.xpmUuids.length)).toEqual([200, 147]);
    expect(remote.mutations[0]).toMatchObject({
      planHash: initial.planHash,
      expectedReviewRevision: 0,
      expectedLocalRevision: 7,
      kind: 'client',
      action: 'create',
    });
    expect(remote.mutations[1]).toMatchObject({
      planHash: 'b'.repeat(63) + '1',
      expectedReviewRevision: 1,
      expectedLocalRevision: 7,
    });
    expect(new Set(remote.mutations.flatMap((input) => input.xpmUuids)).size).toBe(347);
    expect(result.savedCount).toBe(347);
    expect(result.plan.counts.client.reviewed).toBe(347);
    expect(result.plan.counts.client.conflict).toBe(1);
    expect(result.plan.counts.job.parent_pending).toBe(1);
    expect(progress.mock.calls).toEqual([
      [0, 347],
      [200, 347],
      [347, 347],
    ]);
    expect(initial.reviewRevision).toBe(0);
    expect(initial.counts.client.new).toBe(347);
  });

  it('keeps the original chosen cohort even if another record becomes eligible between batches', async () => {
    const initial = plan([
      ...Array.from({ length: 201 }, (_, index) => item(index + 1)),
      item(202, { category: 'conflict' }),
    ]);
    const remote = server(initial, {
      afterSave: (next, call) => {
        if (call === 1) next.items.at(-1)!.category = 'new';
      },
    });
    const result = await save(initial, remote.request);
    expect(result.savedCount).toBe(201);
    expect(remote.mutations[1].xpmUuids).toEqual([uuid(201)]);
    expect(result.plan.items.at(-1)!.decision).toBeNull();
  });

  it('stops before another mutation when a remaining suggested match changes', async () => {
    const initial = plan(
      Array.from({ length: 201 }, (_, index) =>
        item(index + 1, {
          category: 'suggested',
          match: candidate(index + 1),
        }),
      ),
    );
    const remote = server(initial, {
      afterSave: (next) => {
        next.items.at(-1)!.match = candidate(999);
      },
    });
    await expect(save(initial, remote.request, { action: 'link' })).rejects.toMatchObject({
      code: 'RECONCILIATION_CHANGED',
    });
    expect(remote.mutations).toHaveLength(1);
  });

  it.each(['local', 'review'] as const)(
    'stops when the %s revision changes between verified batches',
    async (field) => {
      const initial = plan(Array.from({ length: 201 }, (_, index) => item(index + 1)));
      const remote = server(initial, {
        afterSave: (next) => {
          next[field === 'local' ? 'localRevision' : 'reviewRevision']++;
        },
      });
      await expect(save(initial, remote.request)).rejects.toMatchObject({
        code: 'RECONCILIATION_CHANGED',
      });
      expect(remote.mutations).toHaveLength(1);
    },
  );

  it('does not retry a mutation after an uncertain response', async () => {
    const initial = plan([item(1)]);
    const remote = server(initial, { failMutation: true });
    await expect(save(initial, remote.request)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(remote.calls).toHaveBeenCalledTimes(1);
    expect(remote.mutations).toHaveLength(1);
  });

  it('stops after a successful batch if the following read fails, leaving the saved decisions intact', async () => {
    const initial = plan(Array.from({ length: 201 }, (_, index) => item(index + 1)));
    const remote = server(initial, {
      beforeRead: () => {
        throw new XpmApiError('Read response was lost.', 'NETWORK', 0);
      },
    });
    await expect(save(initial, remote.request)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(remote.mutations).toHaveLength(1);
    expect(remote.current.items.filter((row) => row.decision)).toHaveLength(200);
    expect(remote.current.items.at(-1)!.decision).toBeNull();
  });

  it('stops subsequent requests when the user changes the selected practice during a save', async () => {
    const initial = plan(Array.from({ length: 201 }, (_, index) => item(index + 1)));
    let current = true;
    const remote = server(initial, {
      afterSave: () => {
        current = false;
      },
    });
    await expect(save(initial, remote.request, { isCurrent: () => current })).rejects.toMatchObject(
      { code: 'RECONCILIATION_CHANGED' },
    );
    expect(remote.calls).toHaveBeenCalledTimes(1);
  });

  it('does not save from an expired or incomplete analysis', async () => {
    const initial = plan([item(1)]);
    const remote = server(initial);
    initial.expiresAt = NOW;
    await expect(save(initial, remote.request)).rejects.toMatchObject({
      code: 'RECONCILIATION_CHANGED',
    });
    initial.expiresAt = NOW + 1000;
    initial.counts.client.new = 2;
    await expect(save(initial, remote.request)).rejects.toMatchObject({
      code: 'RECONCILIATION_CHANGED',
    });
    expect(remote.calls).not.toHaveBeenCalled();
  });

  it('can reconfirm a provisional creation without changing its reserved local record ID', async () => {
    const initial = plan([
      item(1, { decision: { action: 'create', localId: uuid(99, '90000000') } }),
    ]);
    const remote = server(initial);
    const result = await save(initial, remote.request);
    expect(result.plan.items[0].decision).toEqual({
      action: 'create',
      localId: uuid(99, '90000000'),
    });
    expect(result.plan.counts.client.reviewed).toBe(1);
  });

  it('can replace a provisional creation with the reviewed suggested existing record', async () => {
    const initial = plan([
      item(1, {
        category: 'suggested',
        decision: { action: 'create', localId: uuid(99, '90000000') },
        match: candidate(1),
      }),
    ]);
    const remote = server(initial);
    const result = await save(initial, remote.request, { action: 'link' });
    expect(result.plan.items[0].decision).toEqual({ action: 'link', localId: candidate(1).id });
  });
});

describe('reconciliation review presentation and manual candidates', () => {
  it('filters jobs to a reviewed parent even when conflict evidence includes another client', () => {
    const parent = item(1, {
      category: 'reviewed',
      decision: { action: 'link', localId: candidate(1).id },
    });
    const job = item(2, { kind: 'job', parentUuid: parent.xpmUuid, category: 'conflict' });
    const initial = plan([parent, job]);
    const correct = candidate(2, candidate(1).id);
    const wrong = candidate(3, candidate(99).id);
    expect(mappingCandidates(initial, job, [wrong, correct, correct])).toEqual([correct]);
    parent.category = 'conflict';
    expect(mappingCandidates(initial, job, [wrong, correct])).toEqual([]);
  });

  it('filters the complete review across pages and retains unresolved job parents in needs-review', () => {
    const initial = plan([
      ...Array.from({ length: 347 }, (_, index) => item(index + 1)),
      item(348, { category: 'conflict' }),
      item(349, { kind: 'job', parentUuid: uuid(1), category: 'parent_pending' }),
    ]);
    expect(filterReconciliation(initial, 'client', 'new')).toHaveLength(347);
    expect(filterReconciliation(initial, 'client', 'new', 'C347')[0].xpmUuid).toBe(uuid(347));
    expect(filterReconciliation(initial, 'job', 'needs_review')).toHaveLength(1);
  });

  it('rejects duplicate or unverified suggested rows rather than exposing bulk actions', () => {
    expect(() => parseReconciliation(plan([item(1), item(1)]))).toThrow();
    expect(() => parseReconciliation(plan([item(1, { category: 'suggested' })]))).toThrow();
  });

  it('shows only genuinely new records in bulk creation counts and explains that every page is covered', () => {
    const initial = plan([
      item(1),
      item(2, { category: 'conflict' }),
      item(3, { category: 'suggested', match: candidate(3) }),
      item(4, { kind: 'job', parentUuid: uuid(1), category: 'parent_pending' }),
    ]);
    const html = renderToStaticMarkup(
      createElement(CatalogueReconciliationSummary, {
        plan: initial,
        kind: 'client',
        busy: false,
        canSave: true,
        onSelect: () => undefined,
        onBulk: () => undefined,
      }),
    );
    expect(html).toContain('Create all new clients (1)');
    expect(html).toContain('Approve suggested client matches (1)');
    expect(html).toContain('including other pages');
    expect(html).toContain('save decisions for the final catalogue preview');
    expect(html).toContain('waiting for a client decision');
    expect(html).not.toContain('Create unresolved records');
  });

  it('disables bulk mutations when the review is stale, even while counts remain visible', () => {
    const html = renderToStaticMarkup(
      createElement(CatalogueReconciliationSummary, {
        plan: plan([item(1)]),
        kind: 'client',
        busy: false,
        canSave: false,
        onSelect: () => undefined,
        onBulk: () => undefined,
      }),
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Create all new clients \(1\)<\/button>/);
  });
});
