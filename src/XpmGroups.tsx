import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GroupReport, GroupTime } from '../server/xpm-groups/types';
import { api, ApiError } from './api';
import { formatDate, formatDuration, formatTime } from './format';
import {
  autoSyncDue,
  groupCsv,
  groupTotals,
  matchingGroups,
  matchesName,
  membershipScope,
  monthToDate,
  rangeError,
  staffReport,
  staffCsv,
  type GroupRange,
  type DirectoryGroup,
} from './xpm-groups-report';
import './xpm-groups.css';

type Props = { csrf: string; isAdmin: boolean; onSynced?: () => void; showPilot?: boolean };
type Time = Omit<GroupTime, 'localId'> | null;

function downloadCsv(csv: string, range: GroupRange, kind = 'groups') {
  const file = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `client-${kind}-${range.from}-to-${range.to}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function syncLabel({ enabled, connectionRevision, syncedAt }: GroupReport) {
  if (!enabled) return 'Group sync is turned off for this deployment.';
  if (connectionRevision === null)
    return 'Connect a practice in Practice Manager to sync client groups.';
  if (syncedAt === null) return 'No groups have been synced for this practice yet.';
  const date = new Date(syncedAt).toISOString();
  return `Last sync ${formatDate(date)} at ${formatTime(date)} Brisbane`;
}

async function readGroups({ from, to }: GroupRange) {
  return api<GroupReport>(`/api/xpm-groups?${new URLSearchParams({ from, to })}`, {
    cache: 'no-store',
    redirect: 'error',
  });
}

function useGroupReport({ csrf, isAdmin, onSynced }: Props) {
  const [report, setReport] = useState<GroupReport | null>(null);
  const [busy, setBusy] = useState<'load' | 'sync' | null>('load');
  const [error, setError] = useState('');
  const requests = useRef({ id: 0, checked: false }).current;
  const synced = useRef(onSynced);
  useEffect(() => {
    synced.current = onSynced;
  }, [onSynced]);

  const load = useCallback(
    async (range: GroupRange, action: 'open' | 'load' | 'sync', saved?: GroupReport) => {
      const id = ++requests.id;
      setBusy(action === 'sync' ? 'sync' : 'load');
      setError('');
      let syncing = false;
      let committed = false;
      try {
        let data = saved ?? (await readGroups(range));
        if (id !== requests.id) return;
        const firstOpen = action === 'open' && !requests.checked;
        requests.checked = true;
        if (action === 'sync' || (firstOpen && autoSyncDue(data, isAdmin))) {
          if (!isAdmin || !csrf || !data.enabled || data.connectionRevision === null) {
            setReport(data);
            return;
          }
          setReport(data);
          setBusy('sync');
          syncing = true;
          const result = await api<{ success: true }>(
            '/api/xpm-groups/sync',
            {
              method: 'POST',
              redirect: 'error',
              body: JSON.stringify({
                expectedConnectionRevision: data.connectionRevision,
                expectedRevision: data.revision,
              }),
            },
            csrf,
          );
          if (result?.success !== true) throw new Error('Group sync was not confirmed.');
          committed = true;
          synced.current?.();
          if (id !== requests.id) return;
          data = await readGroups(range);
        }
        if (id === requests.id) setReport(data);
      } catch (caught) {
        if (id !== requests.id) return;
        const message = caught instanceof ApiError ? caught.message : '';
        if (
          committed ||
          !syncing ||
          (caught instanceof ApiError && [401, 403, 409].includes(caught.status))
        ) {
          setReport(null);
        }
        setError(
          committed
            ? 'Groups synced. Refresh to load the new directory.'
            : message ||
                (syncing
                  ? 'Sync could not be confirmed. Refresh before syncing again.'
                  : 'Unable to load client groups. Refresh to try again.'),
        );
      } finally {
        if (id === requests.id) setBusy(null);
      }
    },
    [csrf, isAdmin, requests],
  );

  useEffect(() => {
    void load(monthToDate(), 'open');
    return () => {
      requests.id++;
    };
  }, [load, requests]);
  return { report, busy, error, load };
}

function displayName(name: string, query: string) {
  return matchesName(name, query) ? <mark>{name}</mark> : name;
}

export function MembershipFilter({
  scope,
  includeOutside,
  onChange,
  isAdmin,
}: {
  scope: ReturnType<typeof membershipScope>;
  includeOutside: boolean;
  onChange: (include: boolean) => void;
  isAdmin: boolean;
}) {
  const { unchecked, outsideClients, outsideMemberships } = scope;
  return (
    <div className="xg-scope">
      <div aria-live="polite">
        <strong>
          {unchecked
            ? 'Active membership not yet checked'
            : includeOutside
              ? 'All group members'
              : 'Active clients only'}
        </strong>
        {unchecked && (
          <p className="xg-note">
            Showing members from the previous sync.{' '}
            {isAdmin
              ? 'Sync to check active membership.'
              : 'Ask an administrator to sync to check active membership.'}
          </p>
        )}
        {outsideClients > 0 && (
          <p className="xg-note">
            {outsideClients} {outsideClients === 1 ? 'client' : 'clients'} outside Xero’s active
            list
            {' · '}
            {outsideMemberships} {outsideMemberships === 1 ? 'membership' : 'memberships'}{' '}
            {includeOutside ? 'included' : 'hidden'}
          </p>
        )}
      </div>
      {outsideClients > 0 && (
        <label>
          <input
            type="checkbox"
            checked={includeOutside}
            onChange={(event) => onChange(event.target.checked)}
          />
          Include clients outside the active list
        </label>
      )}
    </div>
  );
}

function outsideSummary(group: DirectoryGroup) {
  if (group.hiddenMembers) return ` · ${group.hiddenMembers} more outside the active list`;
  const outside = group.clients.filter((client) => client.active === false).length;
  return outside ? ` · ${outside} outside the active list` : '';
}

export function TimeValues({ time, pilot }: { time: Time; pilot: boolean }) {
  const duration = (ms: number) => {
    if (!pilot || ms % 60_000 === 0) return formatDuration(ms);
    if (ms < 1000) return '<1s';
    const wholeSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(wholeSeconds / 60);
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m ${String(wholeSeconds % 60).padStart(2, '0')}s`;
  };
  return (
    <>
      <span>
        <small>Completed</small>
        {time ? duration(time.billableMs + time.nonBillableMs) : '—'}
      </span>
      <span>
        <small>Billable</small>
        {time ? duration(time.billableMs) : '—'}
      </span>
      <span>
        <small>Non-billable</small>
        {time ? duration(time.nonBillableMs) : '—'}
      </span>
    </>
  );
}

export function GroupHours({
  groups,
  search = '',
  pilot = false,
}: {
  groups: DirectoryGroup[];
  search?: string;
  pilot?: boolean;
}) {
  const totals = groupTotals(groups);
  return (
    <div className="xg-hours">
      <div className="xg-time-row xg-total">
        <div>
          <strong>{groups.length === 1 ? groups[0].name : `${groups.length} groups`}</strong>
          <small>
            {pilot
              ? `${totals.linked} pilot client${totals.linked === 1 ? '' : 's'}`
              : `${totals.linked} of ${totals.members} clients linked`}
            {totals.time &&
              ` · ${totals.time.entryCount} completed ${totals.time.entryCount === 1 ? 'entry' : 'entries'}`}
          </small>
        </div>
        <TimeValues time={totals.time} pilot={pilot} />
      </div>
      <p className="xg-note">
        {pilot ? (
          'Only completed pilot entries count. Group membership comes from the saved Xero directory.'
        ) : (
          <>
            {!totals.time && 'No clients in this selection are linked to Timekeeper. '}
            The report uses the selected clients from the latest group sync. It includes completed
            Timekeeper entries for linked clients and excludes draft amendments.
            {totals.linked < totals.members &&
              ' A dash means time is unavailable for an unlinked client.'}
          </>
        )}
        {totals.memberships > totals.members &&
          ' Shared clients appear in each group and count once in the combined total.'}
      </p>
      {groups.map((group) => {
        const { linked, time } = groupTotals([group]);
        return (
          <details
            key={group.uuid}
            open={
              groups.length === 1 ||
              group.clients.some((client) => matchesName(client.name, search))
            }
          >
            <summary className="xg-time-row">
              <div>
                <strong>{displayName(group.name, search)}</strong>
                <small>
                  {pilot
                    ? `${linked} pilot client${linked === 1 ? '' : 's'}`
                    : `${linked} of ${group.clients.length} linked`}
                  {outsideSummary(group)}
                </small>
              </div>
              <TimeValues time={time} pilot={pilot} />
            </summary>
            {group.clients.length === 0 && (
              <p className="xg-note">
                {group.hiddenMembers
                  ? 'No active clients in this group.'
                  : 'No members in this group.'}
              </p>
            )}
            {group.clients.map((client) => (
              <div key={client.uuid} className="xg-time-row xg-member">
                <div>
                  {displayName(client.name, search)}
                  {client.active === false && (
                    <small className="xg-outside">Outside Xero’s active list</small>
                  )}
                  <small>
                    {client.time
                      ? `${client.time.entryCount} ${client.time.entryCount === 1 ? 'entry' : 'entries'}`
                      : pilot
                        ? 'Outside pilot'
                        : 'Unlinked'}
                  </small>
                </div>
                <TimeValues time={client.time} pilot={pilot} />
              </div>
            ))}
          </details>
        );
      })}
    </div>
  );
}

export function GroupDirectory({
  groups,
  search = '',
  viewTime,
}: {
  groups: DirectoryGroup[];
  search?: string;
  viewTime: (id: string) => void;
}) {
  return (
    <div className="xg-directory">
      {groups.map((group) => {
        const { linked, members } = groupTotals([group]);
        return (
          <article key={group.uuid}>
            <div>
              <h3>{displayName(group.name, search)}</h3>
              <p>
                {members} {members === 1 ? 'client' : 'clients'} · {linked} linked
                {outsideSummary(group)}
              </p>
              <button
                type="button"
                className="link-button"
                aria-label={`View time for ${group.name}`}
                onClick={() => viewTime(group.uuid)}
              >
                View time <span aria-hidden="true">→</span>
              </button>
            </div>
            {members ? (
              <ul>
                {group.clients.map((client) => (
                  <li key={client.uuid}>
                    {displayName(client.name, search)}
                    {client.active === false && (
                      <small className="xg-outside">Outside Xero’s active list</small>
                    )}
                    {linked > 0 && linked < members && (
                      <small className={client.time ? 'is-linked' : ''}>
                        {client.time ? 'Linked' : 'Unlinked'}
                      </small>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p>
                {group.hiddenMembers
                  ? 'No active clients in this group.'
                  : 'No members in this group.'}
              </p>
            )}
          </article>
        );
      })}
    </div>
  );
}

export function GroupStaffHours({
  people,
  range,
  disabled,
}: {
  people: ReturnType<typeof staffReport>['people'];
  range: GroupRange;
  disabled: boolean;
}) {
  if (!people.length) return null;
  return (
    <section className="xg-staff" aria-label="Hours by staff member">
      <div className="xg-tools">
        <h3>Hours by staff member</h3>
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || !people.some((person) => person.rows.length)}
          onClick={() => downloadCsv(staffCsv(people, range), range, 'staff-hours')}
        >
          Download staff CSV
        </button>
      </div>
      {people.map((person) => (
        <div key={person.staffId} className="xg-time-row">
          <div>
            <strong>{person.name}</strong>
            <small>
              {person.total.entryCount} completed{' '}
              {person.total.entryCount === 1 ? 'entry' : 'entries'}
            </small>
          </div>
          <TimeValues time={person.total} pilot={false} />
        </div>
      ))}
      <p className="xg-note">
        The staff CSV lists each client once per staff member, even across multiple groups.
      </p>
    </section>
  );
}

export default function XpmGroups(props: Props) {
  const { isAdmin, csrf } = props;
  const { report, busy, error, load } = useGroupReport(props);
  const [search, setSearch] = useState('');
  const [groupId, setGroupId] = useState('');
  const [showTime, setShowTime] = useState(false);
  const [staffId, setStaffId] = useState('');
  const [clientId, setClientId] = useState('');
  const tools = useRef<HTMLDivElement>(null);
  const [dates, setDates] = useState(() => monthToDate());
  const [includeOutside, setIncludeOutside] = useState(false);
  const sorted = useMemo(() => {
    const collator = new Intl.Collator('en-AU', { sensitivity: 'base', numeric: true });
    const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name);
    return (report?.groups ?? [])
      .map((group) => ({ ...group, clients: [...group.clients].sort(byName) }))
      .sort(byName);
  }, [report]);
  const scope = useMemo(() => membershipScope(sorted, includeOutside), [sorted, includeOutside]);
  const { groups } = scope;
  const selected = groups.some((group) => group.uuid === groupId) ? groupId : '';
  const matches = useMemo(
    () => matchingGroups(groups, selected, search),
    [groups, selected, search],
  );
  const breakdown = useMemo(
    () => staffReport(matches, report?.staff, staffId, clientId),
    [matches, report?.staff, staffId, clientId],
  );
  const visible = showTime ? breakdown.visible : matches;
  const totals = useMemo(() => groupTotals(groups), [groups]);
  const changed = dates.from !== report?.from || dates.to !== report?.to;
  const validation = rangeError(dates);
  const canSync = report?.enabled && report.connectionRevision !== null;
  const hasSnapshot = report && report.syncedAt !== null;
  const filtered =
    !!search.trim() || !!selected || (showTime && !!(breakdown.selected || breakdown.clientId));
  return (
    <section className="panel xpm-groups" aria-labelledby="xg-title">
      <header>
        <div>
          <p className="eyebrow">Xero Practice Manager</p>
          <h2 id="xg-title">Client groups</h2>
          <p role="status" className="xg-note">
            {busy === 'sync'
              ? 'Syncing groups and members from Xero…'
              : busy === 'load'
                ? 'Loading client groups…'
                : report && syncLabel(report)}
          </p>
        </div>
        <div className="xg-actions">
          {props.showPilot && hasSnapshot && (
            <a className="button secondary" href="/?setup=xpm-pilot">
              Open pilot mode
            </a>
          )}
          <button
            className="button secondary"
            type="button"
            disabled={!!busy}
            onClick={() =>
              void load(showTime && !validation ? dates : (report ?? monthToDate()), 'load')
            }
          >
            Refresh
          </button>
          {isAdmin && (
            <button
              className="button primary"
              type="button"
              disabled={!!busy || !csrf || !canSync}
              onClick={() => report && void load(report, 'sync', report)}
            >
              {busy === 'sync' ? 'Syncing…' : 'Sync groups from Xero'}
            </button>
          )}
        </div>
      </header>
      {isAdmin && canSync && (
        <p className="xg-note">
          After the first sync, groups refresh when an administrator opens this page and the last
          sync is at least 24 hours old.
        </p>
      )}
      {error && (
        <div role="alert" className="message error">
          {error}
        </div>
      )}
      {report && !hasSnapshot && canSync && (
        <div className="xg-empty">
          <h3>{isAdmin ? 'Sync your first group directory' : 'Waiting for the first sync'}</h3>
          <p>
            {isAdmin
              ? 'Sync groups from Xero to see which clients belong to each group.'
              : 'An administrator can sync the group directory from Xero.'}{' '}
            Members appear even before the client catalogue is linked.
          </p>
        </div>
      )}
      {hasSnapshot && (
        <>
          {groups.length > 0 && (
            <MembershipFilter
              scope={scope}
              includeOutside={includeOutside}
              onChange={setIncludeOutside}
              isAdmin={isAdmin}
            />
          )}
          <dl className="xg-counts">
            <div>
              <dt>Groups</dt>
              <dd>{groups.length}</dd>
            </div>
            <div>
              <dt>
                {!includeOutside && !scope.unchecked ? 'Unique active clients' : 'Unique clients'}
              </dt>
              <dd>{totals.members}</dd>
            </div>
            <div>
              <dt>{!includeOutside && !scope.unchecked ? 'Active memberships' : 'Memberships'}</dt>
              <dd>{totals.memberships}</dd>
            </div>
            <div>
              <dt>Linked to Timekeeper</dt>
              <dd>{totals.linked}</dd>
            </div>
          </dl>
          {groups.length === 0 ? (
            <p className="empty">Xero returned no client groups for this practice.</p>
          ) : (
            <>
              <div className="xg-tools" ref={tools}>
                <div className="xg-views" role="group" aria-label="Group view">
                  <button type="button" aria-pressed={!showTime} onClick={() => setShowTime(false)}>
                    Directory
                  </button>
                  <button type="button" aria-pressed={showTime} onClick={() => setShowTime(true)}>
                    Time report
                  </button>
                </div>
                <button
                  className="button secondary compact"
                  type="button"
                  disabled={!visible.length || !!busy || (showTime && changed)}
                  onClick={() =>
                    downloadCsv(
                      groupCsv(
                        visible,
                        report,
                        false,
                        showTime ? breakdown.selected?.name : undefined,
                      ),
                      report,
                    )
                  }
                >
                  Download CSV
                </button>
              </div>
              <div className="xg-filters">
                <label>
                  Client group
                  <select
                    value={selected}
                    onChange={(e) => {
                      setGroupId(e.target.value);
                      setClientId('');
                    }}
                  >
                    <option value="">All groups</option>
                    {groups.map((group) => (
                      <option key={group.uuid} value={group.uuid}>
                        {group.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Search groups or clients
                  <input
                    type="search"
                    value={search}
                    placeholder="Group or client name"
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setClientId('');
                    }}
                  />
                </label>
              </div>
              {showTime && (
                <div className="xg-filters">
                  <label>
                    Report client
                    <select
                      value={breakdown.clientId}
                      onChange={(e) => setClientId(e.target.value)}
                    >
                      <option value="">All clients</option>
                      {breakdown.options.map((c) => (
                        <option key={c.uuid} value={c.uuid}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Staff member
                    <select
                      value={breakdown.selected?.staffId ?? ''}
                      onChange={(e) => setStaffId(e.target.value)}
                    >
                      <option value="">All staff</option>
                      {report.staff?.map((p) => (
                        <option key={p.staffId} value={p.staffId}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
              {showTime && (
                <form
                  className="xg-range"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!validation && !busy) void load(dates, 'load');
                  }}
                >
                  <label>
                    From (Brisbane)
                    <input
                      type="date"
                      required
                      value={dates.from}
                      onChange={(e) => setDates({ ...dates, from: e.target.value })}
                    />
                  </label>
                  <label>
                    To (Brisbane)
                    <input
                      type="date"
                      required
                      value={dates.to}
                      onChange={(e) => setDates({ ...dates, to: e.target.value })}
                    />
                  </label>
                  <button
                    className="button primary"
                    disabled={!!validation || !!busy}
                    type="submit"
                  >
                    Update report
                  </button>
                  {validation && (
                    <small role="alert" className="field-help">
                      {validation}
                    </small>
                  )}
                </form>
              )}
              <div className="xg-results">
                <strong aria-live="polite">
                  {filtered ? `${visible.length} of ${groups.length} groups` : 'All groups'}
                </strong>
                {filtered && (
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      setGroupId('');
                      setClientId('');
                      setStaffId('');
                      setSearch('');
                    }}
                  >
                    Clear filters
                  </button>
                )}
                {search.trim() && (
                  <span>Results include the selected members of each matching group.</span>
                )}
              </div>
              {!visible.length ? (
                <p className="empty">No groups or clients match these filters.</p>
              ) : showTime && changed ? (
                <p className="empty">
                  {busy ? 'Loading your report…' : 'Select Update report to apply these dates.'}
                </p>
              ) : (
                <>
                  <p className="xg-note">
                    {totals.linked ? (
                      <>
                        {formatDate(report.from)} to {formatDate(report.to)} Brisbane. The CSV lists
                        each membership and counts shared time once.
                      </>
                    ) : (
                      'The CSV uses the same filters. Time appears once clients are linked to Timekeeper.'
                    )}
                  </p>
                  {showTime ? (
                    <>
                      <GroupStaffHours people={breakdown.people} range={report} disabled={!!busy} />
                      <GroupHours groups={visible} search={search} />
                    </>
                  ) : (
                    <GroupDirectory
                      groups={visible}
                      search={search}
                      viewTime={(id) => {
                        setGroupId(id);
                        setClientId('');
                        setStaffId('');
                        setSearch('');
                        setShowTime(true);
                        tools.current?.scrollIntoView({ block: 'center' });
                      }}
                    />
                  )}
                </>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
