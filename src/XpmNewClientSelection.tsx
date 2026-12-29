import { useState } from 'react';
import type { CatalogueReconciliation } from '../server/xpm-catalogue/runtime-types';

const pageSize = 50;

export default function XpmNewClientSelection({
  plan,
  disabled,
  onSelect,
  onSelectionChange,
}: {
  plan: CatalogueReconciliation;
  disabled: boolean;
  onSelect: (ids: readonly string[]) => void;
  onSelectionChange?: () => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);
  const [review, setReview] = useState(false);
  const clients = plan.items.filter((row) => row.kind === 'client' && row.category === 'new');
  const start = page * pageSize;
  const visible = clients.slice(start, start + pageSize);
  const count = selected.size;
  if (!clients.length) return null;

  function change(next: Set<string>) {
    setSelected(next);
    setReview(false);
    onSelectionChange?.();
  }
  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    change(next);
  }

  return (
    <details className="xpm-link-preview">
      <summary>Choose individual new clients ({clients.length})</summary>
      <p>
        Select only the clients you want to add. Unchecked clients stay undecided. Saving these
        decisions leaves the live client list and Xero unchanged.
      </p>
      <div className="xpm-read-toolbar">
        <button
          type="button"
          className="button secondary"
          disabled={disabled || count === clients.length}
          onClick={() => change(new Set(clients.map((row) => row.xpmUuid)))}
        >
          Select all {clients.length} new clients
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={disabled || !count}
          onClick={() => change(new Set())}
        >
          Clear new client selections
        </button>
      </div>
      <p aria-live="polite">
        {count} of {clients.length} new clients selected across all pages
      </p>
      <div
        key={page}
        className="xpm-report-list"
        role="region"
        aria-label="New client selection"
        tabIndex={0}
      >
        <table className="xpm-reconciliation-table">
          <thead>
            <tr>
              <th scope="col">New XPM client</th>
              <th scope="col" style={{ width: '7rem' }}>
                Ref
              </th>
              <th scope="col">Add</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(({ xpmUuid, data }) => (
              <tr key={xpmUuid}>
                <td>
                  {data.name}
                  {data.clientCode && <small> ({data.clientCode})</small>}
                </td>
                <td>{xpmUuid.slice(0, 8)}</td>
                <td>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    aria-label={`Add ${data.name} (${xpmUuid.slice(0, 8)})`}
                    checked={selected.has(xpmUuid)}
                    onChange={() => toggle(xpmUuid)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {clients.length > pageSize && (
        <div className="xpm-read-toolbar">
          <button
            type="button"
            className="button secondary"
            disabled={disabled || !page}
            onClick={() => setPage(page - 1)}
          >
            Previous new clients
          </button>
          <span>
            {start + 1}–{start + visible.length} of {clients.length}
          </span>
          <button
            type="button"
            className="button secondary"
            disabled={disabled || start + pageSize >= clients.length}
            onClick={() => setPage(page + 1)}
          >
            Next new clients
          </button>
        </div>
      )}
      {!review ? (
        <button
          type="button"
          className="button secondary"
          disabled={disabled || !count}
          onClick={() => setReview(true)}
        >
          Review selected new clients
        </button>
      ) : (
        <div>
          <p role="status">
            Save {count} new client {count === 1 ? 'decision' : 'decisions'} for the final preview?{' '}
            {clients.length - count} new {clients.length - count === 1 ? 'client' : 'clients'} will
            stay undecided. Any conflicts still need separate review.
          </p>
          {clients.length > count && clients.length - count <= pageSize && (
            <ul aria-label="New clients left undecided">
              {clients
                .filter((row) => !selected.has(row.xpmUuid))
                .map((row) => (
                  <li key={row.xpmUuid}>
                    {row.data.name} ({row.xpmUuid.slice(0, 8)})
                  </li>
                ))}
            </ul>
          )}
          <div className="xpm-read-toolbar">
            <button
              type="button"
              className="button primary"
              disabled={disabled || !count}
              onClick={() => onSelect(Array.from(selected))}
            >
              Approve {count} selected new {count === 1 ? 'client' : 'clients'}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={disabled}
              onClick={() => setReview(false)}
            >
              Cancel selection review
            </button>
          </div>
        </div>
      )}
    </details>
  );
}
