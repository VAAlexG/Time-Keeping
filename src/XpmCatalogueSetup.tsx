import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CatalogueKind as Kind,
  CatalogueReconciliation,
  ReconciliationItem,
} from '../server/xpm-catalogue/runtime-types';
import { xpmRequest, type XpmRuntimeStatus } from './xpm-runtime-api';
import {
  catalogueReviewSchema,
  eligibleReportClient,
  filterReconciliation,
  mappingCandidates,
  parentDecision,
  readReconciliation,
  reconciliationLabels,
  saveReconciliationGroup,
  type CatalogueReview as Run,
  type ReconciliationFilter,
} from './xpm-catalogue-reconciliation';
import './xpm-catalogue-links.css';

interface CatalogueStatus {
  enabled: boolean;
  source: string;
  tenantId: string | null;
  generation: number;
  localRevision: number;
  connectionRevision: number | null;
  runningLegacySyncs: number;
  canLinkClients?: boolean;
  recentRuns: Run[];
}
interface LocalItem {
  id: string;
  name: string;
  clientId?: string | null;
  code?: string | null;
  active?: boolean | number;
}
interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
interface Preview {
  previewHash: string;
  confirmation: string;
  counts: Record<string, number>;
  unmappedLocalClients: number;
  unmappedLocalJobs: number;
  expiresAt: number;
}
const pageSize = 50;
const plural = (kind: Kind) => (kind === 'client' ? 'clients' : 'jobs');

export function CatalogueReconciliationSummary({
  plan,
  kind,
  busy,
  canSave,
  onSelect,
  onBulk,
}: {
  plan: CatalogueReconciliation;
  kind: Kind;
  busy: boolean;
  canSave: boolean;
  onSelect: (kind: Kind, filter: ReconciliationFilter) => void;
  onBulk: (action: 'link' | 'create') => void;
}) {
  const clients = plan.counts.client;
  const jobs = plan.counts.job;
  const reviewed = clients.existing + clients.reviewed + jobs.existing + jobs.reviewed;
  const needsReview =
    clients.conflict + clients.parent_pending + jobs.conflict + jobs.parent_pending;
  function choose(filter: ReconciliationFilter) {
    const other = kind === 'client' ? 'job' : 'client';
    onSelect(filterReconciliation(plan, kind, filter).length ? kind : other, filter);
  }
  return (
    <div className="xpm-reconciliation-summary">
      <h4>Reconcile the saved catalogue</h4>
      <p className="muted">
        Review the suggestions, approve matches and confirm new records in groups. Save client
        decisions first so each job can be checked against the right client.
      </p>
      <div className="xpm-reconciliation-stats" aria-label="Catalogue reconciliation totals">
        <button disabled={busy} onClick={() => choose('suggested')}>
          <strong>{clients.suggested + jobs.suggested}</strong>
          <span>Suggested matches</span>
        </button>
        <button disabled={busy} onClick={() => onSelect('client', 'new')}>
          <strong>{clients.new}</strong>
          <span>New clients</span>
        </button>
        <button disabled={busy} onClick={() => onSelect('job', 'new')}>
          <strong>{jobs.new}</strong>
          <span>New jobs ready</span>
        </button>
        <button disabled={busy} onClick={() => choose('needs_review')}>
          <strong>{needsReview}</strong>
          <span>Need review</span>
        </button>
        <button disabled={busy} onClick={() => choose('reviewed')}>
          <strong>{reviewed}</strong>
          <span>Reviewed or already linked</span>
        </button>
      </div>
      <div className="xpm-read-toolbar xpm-catalogue-tabs">
        <button
          className={`button ${kind === 'client' ? 'primary' : 'secondary'}`}
          aria-pressed={kind === 'client'}
          disabled={busy}
          onClick={() => onSelect('client', 'all')}
        >
          Clients ({Object.values(clients).reduce((sum, count) => sum + count, 0)})
        </button>
        <button
          className={`button ${kind === 'job' ? 'primary' : 'secondary'}`}
          aria-pressed={kind === 'job'}
          disabled={busy}
          onClick={() => onSelect('job', 'all')}
        >
          Jobs ({Object.values(jobs).reduce((sum, count) => sum + count, 0)})
        </button>
      </div>
      <div className="xpm-read-toolbar xpm-catalogue-actions">
        <button
          className="button primary"
          disabled={busy || !canSave || !plan.counts[kind].suggested}
          onClick={() => onBulk('link')}
        >
          Approve suggested {kind} matches ({plan.counts[kind].suggested})
        </button>
        <button
          className="button secondary"
          disabled={busy || !canSave || !plan.counts[kind].new}
          onClick={() => onBulk('create')}
        >
          Create all new {plural(kind)} ({plan.counts[kind].new})
        </button>
      </div>
      <p className="xpm-read-note muted">
        These actions cover all {plural(kind)} in the selected group, including other pages. They
        save decisions for the final catalogue preview.
      </p>
      {jobs.parent_pending > 0 && (
        <p className="xpm-read-note">
          {jobs.parent_pending} {jobs.parent_pending === 1 ? 'job is' : 'jobs are'} waiting for a
          client decision. Job suggestions update after you save the client mappings.
        </p>
      )}
      <p className="xpm-read-note muted">
        {plan.unmappedLocalClients} existing Timekeeper clients and {plan.unmappedLocalJobs}{' '}
        existing jobs currently have no saved mapping in this review. Their records and history are
        retained.
      </p>
    </div>
  );
}

export function ClientReportLinks({
  plan,
  disabled,
  onLink,
}: {
  plan: CatalogueReconciliation;
  disabled: boolean;
  onLink: (clientUuids: string[]) => void;
}) {
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);
  const eligible = plan.items.filter(eligibleReportClient);
  const selected = eligible.filter((row) => !excluded.has(row.xpmUuid));
  const start = page * pageSize;
  return (
    <section className="xpm-read-practice" aria-label="Link clients for reports">
      <strong>Link clients for reports</strong>
      <span>
        Use existing Timekeeper hours in group reports without switching the catalogue. Jobs, time
        entries and Xero stay unchanged.
      </span>
      {eligible.length ? (
        <details className="xpm-link-preview">
          <summary>
            Preview {eligible.length} exact client {eligible.length === 1 ? 'match' : 'matches'}
          </summary>
          <p>
            Only active, unique matches are included. Untick any pair you want to leave for review.
            No clients will be created.
          </p>
          <div className="xpm-read-toolbar xpm-link-selection">
            <strong>{selected.length} selected</strong>
            <button
              type="button"
              className="link-button"
              disabled={disabled}
              onClick={() =>
                setExcluded(
                  selected.length ? new Set(eligible.map((row) => row.xpmUuid)) : new Set(),
                )
              }
            >
              {selected.length ? 'Clear all selections' : 'Select all matches'}
            </button>
          </div>
          <div
            key={page}
            className="xpm-report-list"
            role="region"
            aria-label="Client pairs"
            tabIndex={0}
          >
            <table className="xpm-reconciliation-table">
              <thead>
                <tr>
                  <th scope="col">Practice Manager client</th>
                  <th scope="col">Timekeeper client</th>
                  <th scope="col">Link</th>
                </tr>
              </thead>
              <tbody>
                {eligible.slice(start, start + pageSize).map((row) => (
                  <tr key={row.xpmUuid}>
                    <td>
                      {row.data.name}
                      <small>{row.data.clientCode || row.xpmUuid.slice(0, 8)}</small>
                    </td>
                    <td>
                      {row.match.name}
                      <small>{row.match.code || row.match.id.slice(0, 8)}</small>
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Link ${row.data.name} to ${row.match.name}`}
                        checked={!excluded.has(row.xpmUuid)}
                        disabled={disabled}
                        onChange={(event) => {
                          const next = new Set(excluded);
                          if (event.target.checked) next.delete(row.xpmUuid);
                          else next.add(row.xpmUuid);
                          setExcluded(next);
                        }}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {eligible.length > pageSize && (
            <div className="xpm-read-toolbar xpm-catalogue-pagination">
              <span>
                {start + 1}–{Math.min(start + pageSize, eligible.length)} of {eligible.length}{' '}
                matches
              </span>
              <div>
                <button
                  type="button"
                  className="button secondary"
                  disabled={disabled || !page}
                  onClick={() => setPage(page - 1)}
                >
                  Previous matches
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={disabled || start + pageSize >= eligible.length}
                  onClick={() => setPage(page + 1)}
                >
                  Next matches
                </button>
              </div>
            </div>
          )}
          <p aria-live="polite">
            <strong>
              {selected.length} of {eligible.length} selected across all pages.
            </strong>{' '}
            Confirmation establishes these links immediately for reports and future reviews. They
            cannot be reassigned here.
          </p>
          <button
            type="button"
            className="button primary"
            disabled={disabled || !selected.length}
            onClick={() => onLink(selected.map((row) => row.xpmUuid))}
          >
            Confirm {selected.length} client {selected.length === 1 ? 'link' : 'links'} for reports
          </button>
        </details>
      ) : (
        <span>No further exact matches are available. Existing links remain in place.</span>
      )}
    </section>
  );
}

export default function XpmCatalogueSetup({
  csrf,
  runtime,
  onChanged,
}: {
  csrf: string;
  runtime: XpmRuntimeStatus | null;
  onChanged: () => Promise<void> | void;
}) {
  const [status, setStatus] = useState<CatalogueStatus | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [plan, setPlan] = useState<CatalogueReconciliation | null>(null);
  const [kind, setKind] = useState<Kind>('client');
  const [filter, setFilter] = useState<ReconciliationFilter>('all');
  const [tableSearch, setTableSearch] = useState('');
  const [pageIndex, setPageIndex] = useState(0);
  const [selected, setSelected] = useState<ReconciliationItem | null>(null);
  const [local, setLocal] = useState<Page<LocalItem>>({ items: [], nextCursor: null });
  const [search, setSearch] = useState('');
  const [localQuery, setLocalQuery] = useState('');
  const [localId, setLocalId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [progress, setProgress] = useState('');
  const working = useRef(false);
  const mounted = useRef(true);
  const viewRevision = useRef(0);
  const statusRevision = useRef(0);
  const connection = runtime?.connection;
  const contextKey = `${csrf}:${runtime?.enabled}:${connection?.tenantId}:${connection?.revision}:${connection?.connected}:${connection?.reconnectRequired}`;
  const latestContext = useRef(contextKey);
  latestContext.current = contextKey;
  useEffect(() => {
    mounted.current = true;
    const revisions = { view: viewRevision, status: statusRevision };
    return () => {
      mounted.current = false;
      revisions.view.current++;
      revisions.status.current++;
    };
  }, []);
  useEffect(() => {
    viewRevision.current++;
    setPlan(null);
    setPreview(null);
    setSelected(null);
  }, [contextKey]);
  const refresh = useCallback(async () => {
    const requestRevision = ++statusRevision.current;
    const current = await xpmRequest<CatalogueStatus>('/api/xpm-catalogue/status', csrf);
    if (mounted.current && statusRevision.current === requestRevision) setStatus(current);
  }, [csrf]);
  useEffect(() => {
    void refresh().catch((error: unknown) => {
      if (mounted.current)
        setProblem(error instanceof Error ? error.message : 'Catalogue status is unavailable.');
    });
  }, [refresh]);
  async function act(operation: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setProblem('');
    setNotice('');
    setProgress('');
    try {
      await operation();
    } catch (error) {
      if (mounted.current) {
        setProblem(
          error instanceof Error ? error.message : 'The catalogue action could not be completed.',
        );
        setPlan(null);
        setPreview(null);
        setSelected(null);
      }
    } finally {
      working.current = false;
      if (mounted.current) {
        setBusy(false);
        setProgress('');
      }
    }
  }
  async function loadRun(id: string, nextKind = kind) {
    const revision = ++viewRevision.current;
    const context = latestContext.current;
    const parsed = catalogueReviewSchema.safeParse(
      await xpmRequest(`/api/xpm-catalogue/runs/${encodeURIComponent(id)}`, csrf),
    );
    if (!parsed.success)
      throw new Error('The saved review response could not be verified. Refresh the review.');
    const current = parsed.data;
    if (!mounted.current || revision !== viewRevision.current || context !== latestContext.current)
      throw new Error('The selected practice changed. Refresh the review.');
    setRun(current);
    setKind(nextKind);
    setPlan(null);
    setSelected(null);
    setLocalId('');
    setPreview(null);
    setConfirmation('');
    setPageIndex(0);
    if (!['staged', 'reviewed'].includes(current.state)) return;
    const result = await readReconciliation(csrf, id);
    if (!mounted.current || revision !== viewRevision.current || context !== latestContext.current)
      throw new Error('The selected practice changed. Refresh the review.');
    if (
      result.reviewRevision !== current.reviewRevision ||
      result.items.filter((item) => item.kind === 'client').length !== current.clientCount ||
      result.items.filter((item) => item.kind === 'job').length !== current.jobCount
    )
      throw new Error('The saved review changed while loading. Refresh the review.');
    setPlan(result);
  }
  async function refreshReview() {
    await refresh();
    if (run) await loadRun(run.id);
  }
  async function loadLocal(item: ReconciliationItem, text = '', after = '') {
    if (!plan) return;
    const revision = viewRevision.current;
    const context = latestContext.current;
    const parent = parentDecision(plan, item);
    if (item.kind === 'job' && !parent) {
      setLocal({ items: [], nextCursor: null });
      return;
    }
    const result = await xpmRequest<Page<LocalItem>>(
      `/api/xpm-catalogue/local?${new URLSearchParams({
        kind: item.kind,
        search: text,
        limit: '100',
        ...(item.kind === 'job' && parent ? { clientId: parent.localId } : {}),
        ...(after ? { after } : {}),
      })}`,
      csrf,
    );
    if (!mounted.current || revision !== viewRevision.current || context !== latestContext.current)
      throw new Error('The selected practice changed. Refresh the review.');
    setLocal((previous) => ({
      items: after
        ? [
            ...previous.items,
            ...result.items.filter((item) => !previous.items.some((row) => row.id === item.id)),
          ]
        : result.items,
      nextCursor: result.nextCursor,
    }));
    setLocalQuery(text);
  }
  async function reviewItem(item: ReconciliationItem) {
    setSelected(item);
    setSearch(item.data.name);
    setLocal({ items: [], nextCursor: null });
    setLocalId(
      item.decision?.action !== 'create' ? (item.decision?.localId ?? item.match?.id ?? '') : '',
    );
    if (item.decision?.action !== 'existing') await loadLocal(item, item.data.name);
  }
  async function saveMapping(action: 'link' | 'create', selectedLocalId = localId) {
    if (!run || !selected || !plan) return;
    if (
      selected.decision?.action === 'existing' &&
      (action !== 'link' || selectedLocalId !== selected.decision.localId)
    )
      throw new Error('An established mapping can only be confirmed for the same saved record.');
    await xpmRequest(
      `/api/xpm-catalogue/runs/${run.id}/mappings`,
      csrf,
      {
        expectedReviewRevision: run.reviewRevision,
        mappings: [
          {
            kind: selected.kind,
            xpmUuid: selected.xpmUuid,
            action,
            ...(action === 'link' ? { localId: selectedLocalId } : {}),
          },
        ],
      },
      'PUT',
    );
    await loadRun(run.id);
    await refresh();
    setNotice('Mapping decision saved. The updated review is ready.');
  }
  function selectGroup(nextKind: Kind, nextFilter: ReconciliationFilter) {
    setKind(nextKind);
    setFilter(nextFilter);
    setTableSearch('');
    setPageIndex(0);
    setSelected(null);
  }
  function linkForReports(clientUuids: string[]) {
    if (!plan || !run || !canLinkClients || !canSave || !clientUuids.length) return;
    const revision = viewRevision.current;
    const context = latestContext.current;
    void act(async () => {
      setSelected(null);
      setPreview(null);
      setConfirmation('');
      const result = await saveReconciliationGroup({
        initialPlan: plan,
        kind: 'client',
        action: 'link-clients',
        reportClientUuids: clientUuids,
        csrf,
        isCurrent: () =>
          mounted.current && revision === viewRevision.current && context === latestContext.current,
        onProgress: (saved, total) =>
          setProgress(`Linking ${saved} of ${total} clients for reports.`),
      });
      setPlan(result.plan);
      if (result.run) setRun(result.run);
      selectGroup('client', 'reviewed');
      await refresh();
      setNotice(
        `Linked ${result.savedCount} ${result.savedCount === 1 ? 'client' : 'clients'} for reports. Open Client groups and choose Time report to see recorded hours.`,
      );
    });
  }
  function approveGroup(action: 'link' | 'create') {
    if (!plan || !run) return;
    const count = plan.counts[kind][action === 'link' ? 'suggested' : 'new'];
    if (!count) return;
    const question =
      action === 'link'
        ? `Approve all ${count} suggested ${kind} matches in this saved review? These decisions will be included in the final catalogue preview.`
        : `Confirm all ${count} new ${plural(kind)} in this saved review? Timekeeper will save the creation decisions for the final catalogue preview.`;
    if (!window.confirm(question)) return;
    const revision = viewRevision.current;
    const context = latestContext.current;
    void act(async () => {
      setSelected(null);
      setPreview(null);
      const result = await saveReconciliationGroup({
        initialPlan: plan,
        kind,
        action,
        csrf,
        isCurrent: () =>
          mounted.current && revision === viewRevision.current && context === latestContext.current,
        onProgress: (saved, total) =>
          setProgress(`Saving ${kind} decisions: ${saved} of ${total}.`),
      });
      setPlan(result.plan);
      if (result.run) setRun(result.run);
      setPageIndex(0);
      await refresh();
      setNotice(
        `${result.savedCount} ${kind} decisions saved. Review the remaining groups, then preview the catalogue switch.`,
      );
    });
  }
  const canStage = Boolean(
    status?.enabled &&
    runtime?.enabled &&
    runtime.configured &&
    connection?.connected &&
    !connection.reconnectRequired &&
    connection.tenantId &&
    connection.throttleUntil <= Date.now(),
  );
  const canSave = Boolean(
    plan &&
    run &&
    plan.runId === run.id &&
    plan.reviewRevision === run.reviewRevision &&
    plan.expiresAt > Date.now() &&
    status?.enabled &&
    connection?.connected &&
    !connection.reconnectRequired &&
    run.tenantId === connection.tenantId &&
    run.connectionRevision === connection.revision &&
    ['staged', 'reviewed'].includes(run.state) &&
    csrf,
  );
  const rows = plan ? filterReconciliation(plan, kind, filter, tableSearch) : [];
  const shownPage = Math.min(pageIndex, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
  const visible = rows.slice(shownPage * pageSize, (shownPage + 1) * pageSize);
  const reviewCount = plan
    ? plan.counts.client.existing +
      plan.counts.client.reviewed +
      plan.counts.job.existing +
      plan.counts.job.reviewed
    : (run?.resolvedCount ?? 0);
  const latestSaved = status?.recentRuns.find(
    (item) =>
      ['staged', 'reviewed'].includes(item.state) &&
      item.tenantId === connection?.tenantId &&
      item.connectionRevision === connection?.revision &&
      item.baseGeneration === status.generation,
  );
  const canLinkClients =
    status?.source === 'legacy' &&
    status.canLinkClients === true &&
    run?.state === 'staged' &&
    latestSaved?.id === run.id &&
    status.connectionRevision === run.connectionRevision;
  const selectedParent = selected && plan ? parentDecision(plan, selected) : null;
  const canMapSelected = Boolean(
    canSave &&
    selected &&
    selected.decision?.action !== 'existing' &&
    (selected.kind === 'client' || selectedParent),
  );
  const possibleOptions = selected
    ? [...(selected.match ? [selected.match] : []), ...selected.candidates, ...local.items]
    : [];
  const localOptions = plan && selected ? mappingCandidates(plan, selected, possibleOptions) : [];
  const establishedRecord =
    selected?.decision?.action === 'existing'
      ? localOptions.find((item) => item.id === selected.decision!.localId)
      : null;
  return (
    <section className="panel xpm-catalogue-setup" aria-busy={busy}>
      <div className="section-heading">
        <div>
          <p className="eyebrow">Client and job catalogue</p>
          <h3>Review the Practice Manager source</h3>
        </div>
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => void act(refreshReview)}
        >
          Refresh {run ? 'saved review' : 'catalogue status'}
        </button>
      </div>
      <p className="muted">
        {status?.source === 'legacy' && status.canLinkClients === true
          ? 'Open a saved review or fetch a new catalogue to link clients for reports. You can leave job review and the catalogue switch for later.'
          : 'Continue a saved review or fetch a new catalogue, reconcile clients and jobs, then preview the switch. Existing time entries, record IDs and billable defaults are preserved.'}
      </p>
      {problem && (
        <div className="message error" role="alert">
          {problem}
          {run && (
            <p>
              Some decisions or client links may already be saved. Refresh this same review before
              continuing.
            </p>
          )}
        </div>
      )}
      {notice && (
        <div className="message success" role="status">
          {notice}
        </div>
      )}
      {progress && (
        <div className="message" role="status" aria-live="polite">
          {progress}
        </div>
      )}
      {status && (
        <p>
          Current source:{' '}
          <strong>{status.source === 'xpm' ? 'Practice Manager' : 'Existing catalogue'}</strong>
          {status.runningLegacySyncs
            ? ` · ${status.runningLegacySyncs} existing import(s) still running`
            : ''}
        </p>
      )}
      {status && !status.enabled && (
        <p className="message warning">
          Practice Manager catalogue changes are turned off for this deployment.
        </p>
      )}
      {!run && latestSaved && (
        <div className="xpm-read-practice">
          <strong>Your saved review is ready to continue</strong>
          <span>
            {latestSaved.clientCount} clients · {latestSaved.jobCount} jobs
          </span>
          <button
            className="button primary"
            disabled={busy || !status?.enabled}
            onClick={() => void act(() => loadRun(latestSaved.id, 'client'))}
          >
            Continue saved review
          </button>
        </div>
      )}
      <div className="xpm-read-toolbar xpm-catalogue-fetch">
        <button
          className="button secondary"
          disabled={busy || !canStage}
          onClick={() =>
            void act(async () => {
              const created = await xpmRequest<Run>('/api/xpm-catalogue/stage', csrf, {
                tenantId: connection!.tenantId,
                expectedConnectionRevision: connection!.revision,
                expectedGeneration: status!.generation,
              });
              setFilter('all');
              setTableSearch('');
              await loadRun(created.id, 'client');
              await refresh();
              setNotice('The new catalogue is ready for reconciliation.');
            })
          }
        >
          Fetch clients and jobs for review
        </button>
        <label>
          Saved review
          <select
            value={run?.id ?? ''}
            disabled={busy}
            onChange={(event) => {
              const id = event.target.value;
              if (id)
                void act(async () => {
                  setFilter('all');
                  setTableSearch('');
                  await loadRun(id, 'client');
                });
            }}
          >
            <option value="">Choose a review</option>
            {(status?.recentRuns ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.state} · {item.clientCount} clients / {item.jobCount} jobs ·{' '}
                {item.id.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {run && (
        <>
          <p>
            <strong>
              {run.state === 'applied' ? 'Catalogue applied' : 'Saved catalogue review'}
            </strong>{' '}
            · {reviewCount} of {run.clientCount + run.jobCount} records reviewed.
          </p>
          {run.state === 'applied' && (
            <p className="message success">
              This review has been applied. Fetch a new catalogue when you want to review further
              changes.
            </p>
          )}
          {['failed', 'running'].includes(run.state) && (
            <p className="message warning">
              This catalogue does not have a completed review. Refresh status or fetch a new
              catalogue.
            </p>
          )}
          {plan && (
            <>
              {canLinkClients && (
                <ClientReportLinks
                  key={plan.planHash}
                  plan={plan}
                  disabled={busy || !canSave || !!status?.runningLegacySyncs}
                  onLink={linkForReports}
                />
              )}
              <CatalogueReconciliationSummary
                plan={plan}
                kind={kind}
                busy={busy}
                canSave={canSave}
                onSelect={selectGroup}
                onBulk={approveGroup}
              />
              <div className="xpm-catalogue-filters">
                <label>
                  Show {plural(kind)}
                  <select
                    value={filter}
                    disabled={busy}
                    onChange={(event) => {
                      setFilter(event.target.value as ReconciliationFilter);
                      setPageIndex(0);
                      setSelected(null);
                    }}
                  >
                    <option value="all">All {plural(kind)}</option>
                    <option value="suggested">Suggested matches</option>
                    <option value="new">New records</option>
                    <option value="needs_review">Need review</option>
                    <option value="reviewed">Reviewed or already linked</option>
                  </select>
                </label>
                <label>
                  Search this review
                  <input
                    value={tableSearch}
                    disabled={busy}
                    onChange={(event) => {
                      setTableSearch(event.target.value);
                      setPageIndex(0);
                    }}
                    placeholder="Name, client or reference"
                  />
                </label>
              </div>
              <div className="table-wrap">
                <table className="xpm-reconciliation-table">
                  <thead>
                    <tr>
                      <th>Practice Manager record</th>
                      <th>Reconciliation</th>
                      <th>Timekeeper record</th>
                      <th>Review</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((item) => (
                      <tr key={`${item.kind}:${item.xpmUuid}`}>
                        <td>
                          <strong>{item.data.name}</strong>
                          {item.data.clientName && <small>{item.data.clientName}</small>}
                          <small>
                            {item.data.jobNumber ||
                              item.data.clientCode ||
                              `Reference ${item.xpmUuid.slice(0, 8)}`}
                          </small>
                        </td>
                        <td>
                          <span
                            className={`review-state ${['conflict', 'parent_pending'].includes(item.category) ? 'needs_attention' : ['existing', 'reviewed'].includes(item.category) ? 'accepted' : 'queued'}`}
                          >
                            {reconciliationLabels[item.category]}
                          </span>
                          <small>{item.reason}</small>
                        </td>
                        <td>
                          {item.match ? (
                            <>
                              <strong>{item.match.name}</strong>
                              <small>
                                {item.match.code || item.match.id.slice(0, 8)}
                                {!item.match.active ? ' · inactive' : ''}
                              </small>
                            </>
                          ) : item.decision?.action === 'create' && item.category === 'reviewed' ? (
                            'New record confirmed'
                          ) : item.candidateCount ? (
                            `${item.candidateCount} possible match${item.candidateCount === 1 ? '' : 'es'}`
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          <button
                            className="link-button"
                            disabled={busy}
                            onClick={() => void act(() => reviewItem(item))}
                          >
                            {item.category === 'existing' ? 'View mapping' : 'Review mapping'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!rows.length && <p className="empty">No {plural(kind)} in this view.</p>}
              {rows.length > 0 && (
                <div className="xpm-read-toolbar xpm-catalogue-pagination">
                  <span>
                    {shownPage * pageSize + 1}–{Math.min((shownPage + 1) * pageSize, rows.length)}{' '}
                    of {rows.length} {plural(kind)}
                  </span>
                  <div>
                    <button
                      className="button secondary"
                      disabled={busy || shownPage === 0}
                      onClick={() => setPageIndex(shownPage - 1)}
                    >
                      Previous page
                    </button>
                    <button
                      className="button secondary"
                      disabled={busy || (shownPage + 1) * pageSize >= rows.length}
                      onClick={() => setPageIndex(shownPage + 1)}
                    >
                      Next page
                    </button>
                  </div>
                </div>
              )}
              {selected && (
                <div className="panel xpm-catalogue-mapping">
                  <div className="section-heading">
                    <h4>Map {selected.data.name}</h4>
                    <button
                      className="link-button"
                      disabled={busy}
                      onClick={() => setSelected(null)}
                    >
                      Close review
                    </button>
                  </div>
                  <p>{selected.reason}</p>
                  {selected.kind === 'job' && !selectedParent ? (
                    <>
                      <p>
                        Review this job’s client first. Its jobs can then be compared with the
                        correct Timekeeper client.
                      </p>
                      <button
                        className="button secondary"
                        disabled={busy}
                        onClick={() => {
                          const parent = plan.items.find(
                            (row) => row.kind === 'client' && row.xpmUuid === selected.parentUuid,
                          );
                          if (parent)
                            void act(async () => {
                              selectGroup('client', 'all');
                              await reviewItem(parent);
                            });
                        }}
                      >
                        Review this client
                      </button>
                    </>
                  ) : selected.decision?.action === 'existing' ? (
                    <>
                      <p>
                        This record is already linked to{' '}
                        <strong>{establishedRecord?.name ?? 'its saved Timekeeper record'}</strong>.
                      </p>
                      {selected.category === 'conflict' ? (
                        <>
                          <p>Review the current details and confirm the same saved record again.</p>
                          <button
                            className="button primary"
                            disabled={busy || !canSave || !establishedRecord}
                            onClick={() =>
                              void act(() => saveMapping('link', selected.decision!.localId))
                            }
                          >
                            Reconfirm this saved record
                          </button>
                          {!establishedRecord && (
                            <p className="muted">
                              The saved record is unavailable for this client. Resolve the mapping
                              conflict before continuing.
                            </p>
                          )}
                        </>
                      ) : (
                        <p>The established mapping will be kept.</p>
                      )}
                    </>
                  ) : (
                    <>
                      <p className="muted">
                        Choose an existing Timekeeper record or confirm a new record.
                        {selected.kind === 'job'
                          ? ' Existing jobs are shown only for this client.'
                          : ''}
                      </p>
                      {selected.candidateCount > selected.candidates.length && (
                        <p className="muted">
                          Showing {selected.candidates.length} of {selected.candidateCount} possible
                          matches. Use search to find another record.
                        </p>
                      )}
                      <label>
                        Find an existing {selected.kind}
                        <input
                          value={search}
                          disabled={busy}
                          onChange={(event) => {
                            setSearch(event.target.value);
                            setLocalId('');
                          }}
                        />
                      </label>
                      <button
                        className="button secondary"
                        disabled={busy || !canMapSelected}
                        onClick={() => void act(() => loadLocal(selected, search))}
                      >
                        Search existing records
                      </button>
                      <label>
                        Existing record
                        <select
                          value={localId}
                          disabled={busy || !canMapSelected}
                          onChange={(event) => setLocalId(event.target.value)}
                        >
                          <option value="">Choose a record</option>
                          {localId && !localOptions.some((item) => item.id === localId) && (
                            <option value={localId} disabled>
                              Previous selection · {localId.slice(0, 8)} · choose a current record
                            </option>
                          )}
                          {localOptions.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name}
                              {item.code ? ` (${item.code})` : ''}
                              {item.active === false || item.active === 0
                                ? ' · inactive'
                                : ''} · {item.id.slice(0, 8)}
                            </option>
                          ))}
                        </select>
                      </label>
                      {!localOptions.length && (
                        <p className="muted">No existing records found for this search.</p>
                      )}
                      {local.nextCursor && (
                        <button
                          className="link-button"
                          disabled={busy || !canMapSelected}
                          onClick={() =>
                            void act(() => loadLocal(selected, localQuery, local.nextCursor!))
                          }
                        >
                          More existing records
                        </button>
                      )}
                      <div className="xpm-read-toolbar xpm-catalogue-actions">
                        <button
                          className="button primary"
                          disabled={
                            busy ||
                            !canMapSelected ||
                            !localOptions.some((item) => item.id === localId)
                          }
                          onClick={() => void act(() => saveMapping('link'))}
                        >
                          Confirm existing record
                        </button>
                        <button
                          className="button secondary"
                          disabled={busy || !canMapSelected}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Confirm a new ${selected.kind} record for ${selected.data.name}? Any existing records will remain separate.`,
                              )
                            )
                              void act(() => saveMapping('create'));
                          }}
                        >
                          Confirm a new local record
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              <div className="xpm-catalogue-preview-action">
                <button
                  className="button primary"
                  disabled={
                    busy ||
                    !canSave ||
                    reviewCount !== run.clientCount + run.jobCount ||
                    !run.clientCount
                  }
                  onClick={() =>
                    void act(async () => {
                      setPreview(
                        await xpmRequest<Preview>(
                          `/api/xpm-catalogue/runs/${run.id}/preview`,
                          csrf,
                          { expectedReviewRevision: run.reviewRevision },
                        ),
                      );
                      setConfirmation('');
                    })
                  }
                >
                  Preview the catalogue switch
                </button>
                {reviewCount !== run.clientCount + run.jobCount && (
                  <p className="muted">
                    Complete the remaining decisions to see the final reconciliation and switch
                    preview.
                  </p>
                )}
              </div>
            </>
          )}
          {preview && (
            <div className="panel">
              <h4>Confirm the reviewed catalogue</h4>
              <p>
                {Object.entries(preview.counts)
                  .map(([name, count]) => `${name.replace(/([A-Z])/g, ' $1')}: ${count}`)
                  .join(' · ')}
              </p>
              <p>
                {preview.unmappedLocalClients} existing clients and {preview.unmappedLocalJobs}{' '}
                existing jobs have no mapping in this snapshot; they remain unchanged.
              </p>
              <p>
                Switching to Practice Manager prevents further imports from the previous catalogue.
                This action does not send time to Xero.
              </p>
              <label>
                Type <strong>{preview.confirmation}</strong> to confirm
                <input
                  value={confirmation}
                  disabled={busy}
                  onChange={(event) => setConfirmation(event.target.value)}
                  autoComplete="off"
                />
              </label>
              <button
                className="button gold"
                disabled={
                  busy ||
                  !canSave ||
                  confirmation !== preview.confirmation ||
                  preview.expiresAt <= Date.now()
                }
                onClick={() =>
                  void act(async () => {
                    await xpmRequest(`/api/xpm-catalogue/runs/${run.id}/promote`, csrf, {
                      previewHash: preview.previewHash,
                      confirmation,
                    });
                    setPreview(null);
                    await loadRun(run.id);
                    await refresh();
                    await onChanged();
                    setNotice(
                      'Practice Manager is now the active client/job catalogue. Existing time and history are unchanged.',
                    );
                  })
                }
              >
                Apply reviewed catalogue and switch source
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
