import { useCallback, useEffect, useRef, useState } from 'react';
import { xpmRequest, type XpmRuntimeStatus } from './xpm-runtime-api';

type Kind = 'client' | 'job';
interface Run {
  id: string;
  tenantId: string;
  connectionRevision: number;
  baseGeneration: number;
  state: string;
  reviewRevision: number;
  clientCount: number;
  jobCount: number;
  resolvedCount: number;
}
interface CatalogueStatus {
  enabled: boolean;
  source: string;
  tenantId: string | null;
  generation: number;
  localRevision: number;
  connectionRevision: number | null;
  runningLegacySyncs: number;
  recentRuns: Run[];
}
interface Item {
  kind: Kind;
  xpmUuid: string;
  parentUuid: string | null;
  data: { name: string; clientCode?: string | null; jobNumber?: string; clientName?: string };
  decision: { action: 'existing' | 'link' | 'create'; localId: string } | null;
}
interface LocalItem {
  id: string;
  name: string;
  clientId?: string;
  code?: string | null;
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
  const [kind, setKind] = useState<Kind>('client');
  const [page, setPage] = useState<Page<Item>>({ items: [], nextCursor: null });
  const [selected, setSelected] = useState<Item | null>(null);
  const [local, setLocal] = useState<Page<LocalItem>>({ items: [], nextCursor: null });
  const [search, setSearch] = useState('');
  const [localId, setLocalId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const working = useRef(false);
  const refresh = useCallback(async () => {
    setStatus(await xpmRequest<CatalogueStatus>('/api/xpm-catalogue/status', csrf));
  }, [csrf]);
  useEffect(() => {
    void refresh().catch((error: unknown) =>
      setProblem(error instanceof Error ? error.message : 'Catalogue status is unavailable.'),
    );
  }, [refresh]);
  async function act(operation: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setProblem('');
    setNotice('');
    try {
      await operation();
    } catch (error) {
      setProblem(
        error instanceof Error ? error.message : 'The catalogue action could not be completed.',
      );
      setPreview(null);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function loadRun(id: string, nextKind = kind, after = '') {
    const [current, items] = await Promise.all([
      xpmRequest<Run>(`/api/xpm-catalogue/runs/${encodeURIComponent(id)}`, csrf),
      xpmRequest<Page<Item>>(
        `/api/xpm-catalogue/runs/${encodeURIComponent(id)}/items?${new URLSearchParams({ kind: nextKind, limit: '100', ...(after ? { after } : {}) })}`,
        csrf,
      ),
    ]);
    setRun(current);
    setKind(nextKind);
    setPage(items);
    setSelected(null);
    setLocalId('');
    setPreview(null);
    setConfirmation('');
  }
  async function loadLocal(item: Item, text = '', after = '') {
    setLocal(
      await xpmRequest<Page<LocalItem>>(
        `/api/xpm-catalogue/local?${new URLSearchParams({ kind: item.kind, search: text, limit: '100', ...(after ? { after } : {}) })}`,
        csrf,
      ),
    );
  }
  async function saveMappings(
    mappings: (
      | { kind: Kind; xpmUuid: string; action: 'create' }
      | { kind: Kind; xpmUuid: string; action: 'link'; localId: string }
    )[],
  ) {
    if (!run) return;
    await xpmRequest(
      `/api/xpm-catalogue/runs/${run.id}/mappings`,
      csrf,
      { expectedReviewRevision: run.reviewRevision, mappings },
      'PUT',
    );
    await loadRun(run.id);
    await refresh();
    setNotice('Mapping decisions saved. Existing time and local record identities are unchanged.');
  }
  const connection = runtime?.connection;
  const canStage = Boolean(
    status?.enabled &&
    runtime?.enabled &&
    runtime.configured &&
    connection?.connected &&
    !connection.reconnectRequired &&
    connection.tenantId &&
    connection.throttleUntil <= Date.now(),
  );
  const unresolved = page.items.filter((item) => !item.decision);
  return (
    <section className="panel" aria-busy={busy}>
      <div className="section-heading">
        <div>
          <p className="eyebrow">Client and job catalogue</p>
          <h3>Review the Practice Manager source</h3>
        </div>
        <button className="button secondary" disabled={busy} onClick={() => void act(refresh)}>
          Refresh catalogue status
        </button>
      </div>
      <p className="muted">
        Fetch clients and current jobs, review how each record matches Timekeeper, then explicitly
        switch the catalogue. Existing time, record IDs and billable defaults are preserved. Missing
        records are not archived by this process.
      </p>
      {problem && (
        <div className="message error" role="alert">
          {problem}
        </div>
      )}
      {notice && (
        <div className="message success" role="status">
          {notice}
        </div>
      )}
      {status && (
        <p>
          Current source:{' '}
          <strong>{status.source === 'xpm' ? 'Practice Manager' : 'Existing catalogue'}</strong> ·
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
      <div className="xpm-read-toolbar">
        <button
          className="button primary"
          disabled={busy || !canStage}
          onClick={() =>
            void act(async () => {
              const created = await xpmRequest<Run>('/api/xpm-catalogue/stage', csrf, {
                tenantId: connection!.tenantId,
                expectedConnectionRevision: connection!.revision,
                expectedGeneration: status!.generation,
              });
              await loadRun(created.id, 'client');
              await refresh();
              setNotice(
                'A complete bounded snapshot is ready for explicit mapping review. The active catalogue has not changed.',
              );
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
              if (event.target.value) void act(() => loadRun(event.target.value, 'client'));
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
            <strong>{run.state}</strong> · {run.resolvedCount} of {run.clientCount + run.jobCount}{' '}
            records reviewed.
          </p>
          <div className="xpm-read-toolbar">
            <button
              className={`button ${kind === 'client' ? 'primary' : 'secondary'}`}
              disabled={busy}
              onClick={() => void act(() => loadRun(run.id, 'client'))}
            >
              Clients ({run.clientCount})
            </button>
            <button
              className={`button ${kind === 'job' ? 'primary' : 'secondary'}`}
              disabled={busy}
              onClick={() => void act(() => loadRun(run.id, 'job'))}
            >
              Jobs ({run.jobCount})
            </button>
            <button
              className="button secondary"
              disabled={busy || !unresolved.length}
              onClick={() => {
                if (
                  window.confirm(
                    `Create ${unresolved.length} new ${kind} records for the unresolved records shown on this page? Review the names first to avoid duplicates.`,
                  )
                )
                  void act(() =>
                    saveMappings(
                      unresolved.map((item) => ({
                        kind: item.kind,
                        xpmUuid: item.xpmUuid,
                        action: 'create',
                      })),
                    ),
                  );
              }}
            >
              Create unresolved records on this page ({unresolved.length})
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Practice Manager record</th>
                  <th>Identity</th>
                  <th>Decision</th>
                  <th>Review</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((item) => (
                  <tr key={item.xpmUuid}>
                    <td>
                      {item.data.name}
                      {item.data.clientName && <small> · {item.data.clientName}</small>}
                    </td>
                    <td>{item.data.jobNumber ?? item.data.clientCode ?? item.xpmUuid}</td>
                    <td>
                      {item.decision
                        ? item.decision.action === 'create'
                          ? 'Create local record'
                          : 'Link existing record'
                        : 'Needs a decision'}
                    </td>
                    <td>
                      <button
                        className="link-button"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            setSelected(item);
                            setSearch(item.data.name);
                            setLocalId('');
                            await loadLocal(item, item.data.name);
                          })
                        }
                      >
                        Review mapping
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!page.items.length && <p className="empty">No records on this page.</p>}
          {page.nextCursor && (
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => void act(() => loadRun(run.id, kind, page.nextCursor!))}
            >
              Next {kind} page
            </button>
          )}
          {selected && (
            <div className="panel">
              <h4>Map {selected.data.name}</h4>
              <p className="muted">
                Choose the existing Timekeeper record explicitly, or create a new record. Names and
                codes are search hints, never automatic identity matches.
              </p>
              <label>
                Find an existing {selected.kind}
                <input value={search} onChange={(event) => setSearch(event.target.value)} />
              </label>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void act(() => loadLocal(selected, search))}
              >
                Search existing records
              </button>
              <label>
                Existing record
                <select value={localId} onChange={(event) => setLocalId(event.target.value)}>
                  <option value="">Choose a record</option>
                  {local.items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                      {item.code ? ` (${item.code})` : ''} · {item.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
              {local.nextCursor && (
                <button
                  className="link-button"
                  disabled={busy}
                  onClick={() => void act(() => loadLocal(selected, search, local.nextCursor!))}
                >
                  More existing records
                </button>
              )}
              <div className="xpm-read-toolbar">
                <button
                  className="button primary"
                  disabled={busy || !localId}
                  onClick={() =>
                    void act(() =>
                      saveMappings([
                        { kind: selected.kind, xpmUuid: selected.xpmUuid, action: 'link', localId },
                      ]),
                    )
                  }
                >
                  Confirm existing record
                </button>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      saveMappings([
                        { kind: selected.kind, xpmUuid: selected.xpmUuid, action: 'create' },
                      ]),
                    )
                  }
                >
                  Create a new local record
                </button>
              </div>
            </div>
          )}
          <button
            className="button primary"
            disabled={
              busy || run.resolvedCount !== run.clientCount + run.jobCount || !status?.enabled
            }
            onClick={() =>
              void act(async () => {
                setPreview(
                  await xpmRequest<Preview>(`/api/xpm-catalogue/runs/${run.id}/preview`, csrf, {
                    expectedReviewRevision: run.reviewRevision,
                  }),
                );
                setConfirmation('');
              })
            }
          >
            Preview the catalogue switch
          </button>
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
                Switching the source prevents further FYI and CSV catalogue imports. This action
                does not send time to Xero.
              </p>
              <label>
                Type <strong>{preview.confirmation}</strong> to confirm
                <input
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  autoComplete="off"
                />
              </label>
              <button
                className="button gold"
                disabled={
                  busy || confirmation !== preview.confirmation || preview.expiresAt <= Date.now()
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
