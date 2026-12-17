import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PilotAction, PilotData, PilotEntry } from '../server/xpm-groups/types';
import { ApiError } from './api';
import { formatDate, formatTime, localDate, toBrisbaneLocalInput } from './format';
import { GroupHours } from './XpmGroups';
import {
  groupCsv,
  groupTotals,
  matchingGroups,
  monthToDate,
  rangeError,
  type GroupRange,
} from './xpm-groups-report';
import {
  elapsed,
  manualProblem,
  pilotGroups,
  pilotOptions,
  requestPilot,
  suggestedStart,
} from './xpm-pilot';
import './xpm-pilot.css';

type Controls = {
  data: PilotData;
  disabled: boolean;
  change: (action: PilotAction) => Promise<PilotData | null>;
};

const notices: Record<PilotAction['action'], string> = {
  select: 'Client added to your pilot.',
  deselect: 'Client removed from your pilot.',
  manual: 'Pilot entry saved.',
  start: 'Pilot timer started.',
  stop: 'Pilot timer stopped and saved.',
  delete: 'Pilot entry deleted.',
  reset: 'Your pilot selections and time have been cleared.',
};

function usePilot(csrf: string) {
  const [data, setData] = useState<PilotData | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const requests = useRef({ seq: 0, saving: false }).current;
  const run = useCallback(
    async (range: GroupRange, edit?: { current: PilotData; action: PilotAction }) => {
      if (requests.saving) return null;
      const seq = ++requests.seq;
      requests.saving = !!edit;
      setError('');
      setMessage('');
      setBusy(true);
      try {
        const next = await requestPilot(range, edit && { ...edit, csrf });
        if (seq !== requests.seq) return null;
        setData(next);
        setNeedsRefresh(false);
        if (edit) {
          const { action } = edit;
          const outside =
            action.action === 'manual' &&
            (action.startLocal.slice(0, 10) < range.from ||
              action.startLocal.slice(0, 10) > range.to);
          setMessage(
            notices[action.action] +
              (outside ? ' The start date is outside your current report. See All entries.' : ''),
          );
        }
        return next;
      } catch (cause) {
        if (seq !== requests.seq) return null;
        const status = cause instanceof ApiError ? cause.status : 0;
        if ([401, 403, 404, 409].includes(status)) setData(null);
        const uncertain = status === 0 || status >= 500;
        const refresh = uncertain || status === 409;
        if (refresh) setNeedsRefresh(true);
        setError(
          edit && uncertain
            ? 'The change could not be confirmed.'
            : cause instanceof ApiError
              ? cause.message
              : 'Unable to load your pilot.',
        );
        return null;
      } finally {
        if (seq === requests.seq) {
          requests.saving = false;
          setBusy(false);
        }
      }
    },
    [csrf, requests],
  );
  useEffect(() => {
    void run(monthToDate());
    return () => {
      requests.seq++;
      requests.saving = false;
    };
  }, [requests, run]);
  return { data, busy, needsRefresh, error, message, run };
}

function GroupFilter({
  groups,
  value,
  onChange,
  label,
}: {
  groups: PilotData['groups'];
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <label>
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">All groups</option>
        {groups.map((group) => (
          <option key={group.uuid} value={group.uuid}>
            {group.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function PilotClients({ data, disabled, change }: Controls) {
  const [group, setGroup] = useState('');
  const [search, setSearch] = useState('');
  const groups = useMemo(
    () =>
      data.groups
        .filter((g) => g.clients.some((c) => c.active === true))
        .sort((a, b) => a.name.localeCompare(b.name, 'en-AU')),
    [data.groups],
  );
  const groupId = groups.some((g) => g.uuid === group) ? group : '';
  const clients = useMemo(() => pilotOptions(groups, groupId, search), [groups, groupId, search]);
  const selected = new Set(data.selected.map((c) => c.uuid));
  const recorded = new Set(data.entries.map((e) => e.clientUuid));
  return (
    <section className="panel xp-picker">
      <div className="xp-row">
        <h3>Pilot clients</h3>
        <span className="total-rule">{selected.size} of 10 selected</span>
      </div>
      {data.selected.length > 0 && (
        <ul className="xp-picks">
          {data.selected.map((client) => (
            <li key={client.uuid}>
              {client.name}
              {!client.active && <strong>Outside active groups</strong>}
              {!recorded.has(client.uuid) && (
                <button
                  type="button"
                  aria-label={`Remove ${client.name} from pilot`}
                  disabled={disabled}
                  onClick={() => void change({ action: 'deselect', clientUuid: client.uuid })}
                >
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!groups.length ? (
        <p className="xp-note">
          Sync active members in Client groups to make clients available here.
        </p>
      ) : (
        <>
          <div className="xp-filter">
            <GroupFilter label="Client group" groups={groups} value={groupId} onChange={setGroup} />
            <label>
              Find a client or group
              <input
                type="search"
                placeholder="Search by name"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </div>
          <div className="xp-options" role="group" aria-label="Active group members">
            {clients.map((client) => {
              const checked = selected.has(client.uuid);
              return (
                <label key={client.uuid}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={
                      disabled || (checked ? recorded.has(client.uuid) : selected.size >= 10)
                    }
                    onChange={() =>
                      void change({
                        action: checked ? 'deselect' : 'select',
                        clientUuid: client.uuid,
                      })
                    }
                  />
                  <span>
                    {client.name}
                    <small>{client.groups.join(' · ')}</small>
                  </span>
                </label>
              );
            })}
            {!clients.length && <p className="empty">No matching active clients.</p>}
          </div>
          <p className="xp-note">
            {recorded.size
              ? 'Delete a client’s pilot entries before removing them.'
              : 'Select a client to start recording time. Your choices save automatically.'}
          </p>
        </>
      )}
    </section>
  );
}

function RunningTimer({ entry, data, disabled, change }: Controls & { entry: PilotEntry }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const handle = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(handle);
  }, []);
  const start = new Date(entry.startAt).toISOString();
  return (
    <div className="xp-clock">
      <p className="eyebrow">Pilot timer running</p>
      <strong>{data.selected.find((c) => c.uuid === entry.clientUuid)?.name}</strong>
      <div className="timer-digits" role="timer">
        {elapsed(now - entry.startAt)}
      </div>
      <p className="xp-note">
        Started {formatDate(start)} at {formatTime(start)} Brisbane ·{' '}
        {entry.billable ? 'Billable' : 'Non-billable'}
      </p>
      {entry.note && <p>{entry.note}</p>}
      <button
        type="button"
        className="button primary"
        disabled={disabled}
        onClick={() => void change({ action: 'stop', entryId: entry.id })}
      >
        Stop and save pilot time
      </button>
    </div>
  );
}

export function PilotRecorder({ data, disabled, change }: Controls) {
  const [manual, setManual] = useState(true);
  const [chosen, setChosen] = useState(() => data.selected.find((c) => c.active)?.uuid ?? '');
  const [billable, setBillable] = useState(true);
  const [note, setNote] = useState('');
  const [start, setStart] = useState(() => suggestedStart(data.entries));
  const [date, clock] = start.split('T');
  const [minutes, setMinutes] = useState('30');
  const active = data.selected.filter((client) => client.active);
  const clientUuid = chosen
    ? active.some((c) => c.uuid === chosen)
      ? chosen
      : ''
    : active[0]?.uuid;
  const running = data.entries.find((entry) => entry.endAt === null);
  const problem = manual
    ? manualProblem(data.entries, start, Number(minutes))
    : data.entries.some((entry) => entry.endAt !== null && entry.endAt > Date.now())
      ? 'A future pilot entry overlaps this timer. Remove it in All entries, or refresh after it ends.'
      : '';
  const blocked = disabled || !clientUuid || data.entries.length >= 250;
  return (
    <section className="panel xp-recorder">
      <div className="xp-row">
        <h3>Record pilot time</h3>
        <span className="xp-note">Brisbane</span>
      </div>
      {running ? (
        <RunningTimer entry={running} data={data} disabled={disabled} change={change} />
      ) : (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (blocked || problem || !clientUuid) return;
            const common = { clientUuid, billable, note: note.trim() };
            const result = await change(
              manual
                ? {
                    action: 'manual',
                    ...common,
                    startLocal: start,
                    durationMinutes: Number(minutes),
                  }
                : { action: 'start', ...common },
            );
            if (result) {
              setNote('');
              if (manual)
                setStart(
                  toBrisbaneLocalInput(
                    new Date(
                      Date.parse(start + ':00+10:00') + Number(minutes) * 60_000,
                    ).toISOString(),
                  ),
                );
            }
          }}
        >
          <div className="xg-views" role="group" aria-label="Pilot entry method">
            <button
              type="button"
              aria-pressed={manual}
              disabled={disabled}
              onClick={() => setManual(true)}
            >
              Manual entry
            </button>
            <button
              type="button"
              aria-pressed={!manual}
              disabled={disabled}
              onClick={() => setManual(false)}
            >
              Timer
            </button>
          </div>
          <fieldset disabled={disabled || !active.length || data.entries.length >= 250}>
            <label>
              Pilot client
              <select required value={clientUuid ?? ''} onChange={(e) => setChosen(e.target.value)}>
                {!clientUuid && (
                  <option value="">
                    {active.length ? 'Choose a pilot client' : 'Select an active client first'}
                  </option>
                )}
                {active.map((client) => (
                  <option value={client.uuid} key={client.uuid}>
                    {client.name}
                  </option>
                ))}
              </select>
            </label>
            {manual && (
              <div className="xp-when">
                <label>
                  Date
                  <input
                    required
                    type="date"
                    value={date}
                    onChange={(e) => setStart(e.target.value + 'T' + clock)}
                  />
                </label>
                <label>
                  Start time
                  <input
                    required
                    type="time"
                    value={clock}
                    onChange={(e) => setStart(date + 'T' + e.target.value)}
                  />
                </label>
                <label>
                  Minutes
                  <input
                    required
                    type="number"
                    min={1}
                    max={1440}
                    step={1}
                    value={minutes}
                    onChange={(e) => setMinutes(e.target.value)}
                  />
                </label>
              </div>
            )}
            <label>
              Notes (optional)
              <input
                type="text"
                maxLength={240}
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  if (clientUuid) setChosen(clientUuid);
                }}
              />
            </label>
            <div className="xp-row">
              <label className="xp-check">
                <input
                  type="checkbox"
                  checked={billable}
                  onChange={(e) => setBillable(e.target.checked)}
                />{' '}
                Billable
              </label>
              <button className="button primary" type="submit" disabled={!!problem || blocked}>
                {manual ? 'Save pilot entry' : 'Start pilot timer'}
              </button>
            </div>
          </fieldset>
          {data.entries.length >= 250 ? (
            <p className="xp-note">
              The pilot holds 250 entries. Delete an entry to record more time.
            </p>
          ) : (
            problem && (
              <small role="alert" className="field-help">
                {problem}
              </small>
            )
          )}
        </form>
      )}
    </section>
  );
}

function PilotRemoval({
  disabled,
  label,
  warning,
  remove,
}: {
  disabled: boolean;
  label?: string;
  warning: string;
  remove: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  if (!confirm)
    return (
      <button
        type="button"
        className="link-button danger-text"
        disabled={disabled}
        aria-label={label ? `Delete ${label}` : undefined}
        onClick={() => setConfirm(true)}
      >
        {label ? 'Delete' : 'Reset my pilot'}
      </button>
    );
  return (
    <div
      className="xp-row xp-confirm"
      role="group"
      aria-label={label ? 'Delete pilot entry' : 'Reset pilot'}
    >
      <span role="alert">{warning}</span>
      <button className="button secondary compact" type="button" onClick={() => setConfirm(false)}>
        Cancel
      </button>
      <button
        className="button primary compact"
        type="button"
        disabled={disabled}
        onClick={() => {
          setConfirm(false);
          remove();
        }}
      >
        {label ? 'Confirm delete' : 'Confirm reset'}
      </button>
    </div>
  );
}

export function PilotLedger({ data, disabled, change }: Controls) {
  const names = new Map(data.selected.map((client) => [client.uuid, client.name]));
  const sorted = [...data.entries].sort((a, b) => b.startAt - a.startAt);
  if (!sorted.length)
    return <p className="empty">Your manual entries and timers will appear here.</p>;
  return (
    <ul className="xp-ledger">
      {sorted.map((entry) => {
        const name = names.get(entry.clientUuid) ?? 'Former pilot client';
        const start = new Date(entry.startAt).toISOString();
        const end = entry.endAt === null ? null : new Date(entry.endAt).toISOString();
        const duration = entry.endAt === null ? 'Running' : elapsed(entry.endAt - entry.startAt);
        const label = `${name} · ${formatDate(start)} at ${formatTime(start)} Brisbane`;
        return (
          <li key={entry.id}>
            <div>
              <strong>{name}</strong>
              <small>
                {formatDate(start)} · {formatTime(start)}
                {end &&
                  ` – ${localDate(start) === localDate(end) ? '' : formatDate(end) + ' '}${formatTime(end)}`}
              </small>
              {entry.note && <p>{entry.note}</p>}
            </div>
            <div>
              <strong>{duration}</strong>
              <small>{entry.billable ? 'Billable' : 'Non-billable'}</small>
            </div>
            <PilotRemoval
              key={data.revision}
              label={label}
              disabled={disabled}
              warning={`Permanently delete this ${end ? 'pilot entry' : 'running pilot timer'}?`}
              remove={() => void change({ action: 'delete', entryId: entry.id })}
            />
          </li>
        );
      })}
    </ul>
  );
}

function downloadPilot(groups: PilotData['groups'], range: GroupRange) {
  const url = URL.createObjectURL(
    new Blob(['\uFEFF', groupCsv(groups, range, true)], { type: 'text/csv;charset=utf-8' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `pilot-group-hours-${range.from}-to-${range.to}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PilotResults({
  data,
  disabled,
  change,
  update,
}: Controls & { update: (range: GroupRange) => void }) {
  const [ledger, setLedger] = useState(false);
  const [group, setGroup] = useState('');
  const [dates, setDates] = useState({ from: data.from, to: data.to });
  const groups = useMemo(() => pilotGroups(data), [data]);
  const selected = groups.some((item) => item.uuid === group) ? group : '';
  const visible = matchingGroups(groups, selected, '');
  const missing = data.selected.length - groupTotals(groups).members;
  const validation = rangeError(dates);
  const changed = dates.from !== data.from || dates.to !== data.to;
  return (
    <section className="panel xpm-groups xp-results">
      <div className="xp-row">
        <div className="xg-views" role="group" aria-label="Pilot results">
          <button type="button" aria-pressed={!ledger} onClick={() => setLedger(false)}>
            Pilot group report
          </button>
          <button type="button" aria-pressed={ledger} onClick={() => setLedger(true)}>
            All entries ({data.entries.length})
          </button>
        </div>
        {!ledger && visible.length > 0 && (
          <button
            type="button"
            className="button secondary compact"
            disabled={changed || disabled}
            onClick={() => downloadPilot(visible, data)}
          >
            Download pilot CSV
          </button>
        )}
      </div>
      {ledger ? (
        <>
          <p className="xp-note">
            Your pilot entries across all dates and groups. Times are in Brisbane.
          </p>
          <PilotLedger data={data} disabled={disabled} change={change} />
        </>
      ) : (
        <>
          {missing > 0 && (
            <p className="message warning">
              {missing} {missing === 1 ? 'client no longer belongs' : 'clients no longer belong'} to
              a saved group. Their time remains in All entries.
            </p>
          )}
          {groups.length ? (
            <>
              <form
                className="xp-report-filter"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!validation && !disabled) update(dates);
                }}
              >
                <GroupFilter
                  label="Report group"
                  value={selected}
                  onChange={setGroup}
                  groups={groups}
                />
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
                  type="submit"
                  className="button primary"
                  disabled={disabled || !!validation}
                >
                  Update report
                </button>
              </form>
              {validation ? (
                <p className="message error" role="alert">
                  {validation}
                </p>
              ) : changed ? (
                <p className="empty">Select Update report to apply these dates.</p>
              ) : (
                <GroupHours pilot groups={visible} />
              )}
            </>
          ) : (
            !missing && (
              <p className="empty">
                Select clients above to see their groups and completed pilot time.
              </p>
            )
          )}
        </>
      )}
    </section>
  );
}

export default function XpmPilot({ csrf }: { csrf: string }) {
  const { data, busy, needsRefresh, error, message, run } = usePilot(csrf);
  const [reset, setReset] = useState(0);
  const disabled = busy || needsRefresh || !csrf;
  async function change(action: PilotAction) {
    if (!data || disabled) return null;
    const result = await run(data, { current: data, action });
    if (result && action.action === 'reset') setReset((value) => value + 1);
    return result;
  }
  const controls = data && { data, disabled, change };
  return (
    <div className="xpm-pilot">
      <header className="xp-row">
        <div>
          <p className="eyebrow">Private test</p>
          <h2>Pilot mode</h2>
          <p className="xp-note">
            Try real clients with your own pilot entries. Your catalogue and regular timesheets stay
            unchanged. Nothing is sent to Xero.
          </p>
        </div>
        <button
          type="button"
          className="button secondary compact"
          disabled={busy}
          onClick={() => void run(data ?? monthToDate())}
        >
          Refresh pilot
        </button>
      </header>
      {error && (
        <div className="message error" role="alert">
          {error}
          {needsRefresh && ' Refresh the pilot to continue.'}
        </div>
      )}
      {busy && !data && (
        <p className="loading" role="status">
          Loading pilot clients…
        </p>
      )}
      {controls && (
        <div key={`${controls.data.connectionRevision}:${reset}`} className="xp-body">
          <div className="xp-work">
            <PilotClients {...controls} />
            <PilotRecorder {...controls} />
          </div>
          <div className="xp-row xp-status">
            <span role="status">{busy ? 'Updating pilot…' : message}</span>
            <span>
              Group directory synced {formatDate(new Date(controls.data.syncedAt).toISOString())}
            </span>
          </div>
          <PilotResults {...controls} update={(range) => void run(range)} />
          <footer className="xp-row">
            <span>Resetting clears only your pilot clients, entries and running timer.</span>
            <PilotRemoval
              key={controls.data.revision}
              disabled={
                disabled || (!controls.data.selected.length && !controls.data.entries.length)
              }
              warning={`Permanently reset your pilot? This clears all selected clients (${controls.data.selected.length}) and pilot entries (${controls.data.entries.length}), including any running timer.`}
              remove={() => void change({ action: 'reset', confirm: true })}
            />
          </footer>
        </div>
      )}
    </div>
  );
}
