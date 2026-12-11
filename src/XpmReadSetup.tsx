import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createXpmReadApi, XpmReadApiError, xpmProblemMessage } from './xpm-read-api';
import type { XpmReadStatus } from './xpm-read-contracts';
import {
  confirmedXpmPractice,
  currentXpmProof,
  formatXpmTime,
  pendingPracticeChoices,
  xpmCallbackMessage,
  xpmProofRequest,
} from './xpm-read-setup';
import './xpm-read.css';

type Action = 'refresh' | 'connect' | 'select' | 'proof' | 'disconnect';
interface ViewProps {
  data: XpmReadStatus | null;
  now: number;
  busy: Action | null;
  fresh: boolean;
  csrfReady: boolean;
  problem: string;
  notice: string;
  callbackProblem: string | null;
  retryUntil: number;
  selection: string;
  confirmation: string;
  disconnectConfirmed: boolean;
  onAction: (action: Action) => void;
  onSelection: (value: string) => void;
  onConfirmation: (value: string) => void;
  onDisconnectConfirmation: (value: boolean) => void;
}

/** Controlled presentation also supports server-rendered accessibility/state checks. */
export function XpmReadSetupView(props: ViewProps) {
  const { data, now, busy, onAction } = props;
  const choices = data ? pendingPracticeChoices(data, now) : [];
  const selected = choices.find((choice) => choice.key === props.selection);
  const connection = data?.connection;
  const lastProof = data ? currentXpmProof(data) : null;
  const waitUntil = Math.max(props.retryUntil, connection?.throttleUntil ?? 0);
  const waiting = waitUntil > now;
  const remoteBlocked = Boolean(busy) || !props.csrfReady || !props.fresh || waiting;
  const canSelect = data && confirmedXpmPractice(data, props.selection, props.confirmation, now);
  const canCheck = data && xpmProofRequest(data, now, props.retryUntil);
  const stateLabel = !data
    ? 'Checking setup'
    : !data.enabled
      ? 'Checks turned off'
      : !data.configured
        ? 'Setup needs attention'
        : connection?.reconnectRequired
          ? 'Reconnect needed'
          : connection?.connected
            ? 'Practice selected'
            : 'Ready to connect';

  return (
    <div className="xpm-read-setup" aria-busy={Boolean(busy)}>
      <section className="panel xpm-read-hero">
        <div>
          <p className="eyebrow">Practice setup</p>
          <h2>Xero Practice Manager</h2>
          <p className="muted">
            Connect your practice, confirm it, then check access to clients and current jobs.
          </p>
        </div>
        <div className="xpm-read-state">
          <span>Read-only check</span>
          <strong>{stateLabel}</strong>
        </div>
      </section>

      {props.callbackProblem && (
        <div className="message warning" role="alert">
          {props.callbackProblem}
        </div>
      )}
      {props.problem && (
        <div className="message error" role="alert">
          {props.problem}
        </div>
      )}
      {props.notice && (
        <div className="message success" role="status">
          {props.notice}
        </div>
      )}
      <div className="xpm-read-toolbar">
        <p className="muted">Your practice records stay unchanged during this check.</p>
        <button
          className="button secondary"
          disabled={Boolean(busy)}
          onClick={() => onAction('refresh')}
        >
          {busy === 'refresh' ? 'Refreshing…' : 'Refresh status'}
        </button>
      </div>

      {!data ? (
        <p className="loading" role="status">
          {busy
            ? 'Loading connection status…'
            : 'Connection status is unavailable. Refresh status to try again.'}
        </p>
      ) : (
        <>
          {!props.csrfReady && (
            <div className="message warning">
              Reload the page to renew your administrator session before making changes.
            </div>
          )}
          {!props.fresh && (
            <div className="message warning">
              Refresh status before continuing. The connection shown may have changed.
            </div>
          )}
          {!data.enabled ? (
            <div className="message warning">
              Connection checks are turned off for this deployment. Saved connection details are
              hidden while checks are off; this does not mean a saved connection has been removed.
            </div>
          ) : (
            !data.configured && (
              <div className="message warning">
                This deployment needs its connection settings before you can continue. Ask the app
                administrator to finish setup. Xero sign-in details are never entered on this
                screen.
              </div>
            )
          )}
          {waiting && (
            <div className="message warning" role="status">
              Please wait until{' '}
              <time dateTime={new Date(waitUntil).toISOString()}>{formatXpmTime(waitUntil)}</time>{' '}
              before another Xero action. Refresh status when that time has passed.
            </div>
          )}

          <div className="xpm-read-grid">
            <section className="panel">
              <p className="eyebrow">Step 1</p>
              <h3>Connect with Xero</h3>
              <p className="muted">
                Use a Xero account that can connect apps for the intended Practice Manager practice.
              </p>
              {connection?.connected && (
                <div className="xpm-read-practice">
                  <strong>{connection.tenantName ?? 'Practice name unavailable'}</strong>
                  <span>Selected practice UUID</span>
                  <code>{connection.tenantId}</code>
                </div>
              )}
              {connection?.reconnectRequired && (
                <p className="message warning">
                  This connection needs a new Xero sign-in before you can check access.
                </p>
              )}
              <button
                className="button gold"
                disabled={remoteBlocked || !data.enabled || !data.configured}
                onClick={() => onAction('connect')}
              >
                {busy === 'connect'
                  ? 'Opening Xero…'
                  : connection?.connected
                    ? 'Reconnect with Xero'
                    : 'Connect with Xero'}
              </button>
              {connection?.connected && (
                <p className="muted xpm-read-note">
                  A new sign-in keeps the current practice until you confirm a replacement.
                </p>
              )}
            </section>

            <section className="panel">
              <p className="eyebrow">Step 2</p>
              <h3>Confirm the practice</h3>
              {choices.length ? (
                <>
                  <p className="muted">
                    Choose the practice you intend to connect. Verify its UUID before confirming,
                    even if only one practice is listed.
                  </p>
                  <label htmlFor="xpm-practice-choice">
                    Practice
                    <select
                      id="xpm-practice-choice"
                      value={selected ? props.selection : ''}
                      disabled={remoteBlocked || !data.enabled || !data.configured}
                      onChange={(event) => props.onSelection(event.target.value)}
                    >
                      <option value="">Choose a practice</option>
                      {choices.map((choice) => (
                        <option key={choice.key} value={choice.key}>
                          {choice.tenantName ?? 'Practice name unavailable'} · {choice.tenantId} ·
                          expires {formatXpmTime(choice.expiresAt)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {selected && (
                    <div className="xpm-read-practice">
                      <span>Verify this practice UUID</span>
                      <code>{selected.tenantId}</code>
                      <small>Selection expires {formatXpmTime(selected.expiresAt)}.</small>
                    </div>
                  )}
                  <label htmlFor="xpm-practice-confirmation">
                    Enter the exact practice UUID to confirm
                    <input
                      id="xpm-practice-confirmation"
                      value={props.confirmation}
                      disabled={remoteBlocked || !selected || !data.enabled || !data.configured}
                      onChange={(event) => props.onConfirmation(event.target.value)}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  </label>
                  <button
                    className="button gold"
                    disabled={remoteBlocked || !canSelect}
                    onClick={() => onAction('select')}
                  >
                    {busy === 'select' ? 'Confirming…' : 'Confirm practice'}
                  </button>
                </>
              ) : (
                <p className="muted">
                  {data.pending.length
                    ? 'This authorisation has expired. Start a new connection with Xero.'
                    : connection?.connected
                      ? 'The practice shown in Step 1 is selected. A new Xero sign-in will offer a new choice here.'
                      : 'After Xero sign-in, the practices available to that account will appear here. Nothing is selected automatically.'}
                </p>
              )}
            </section>

            <section className="panel xpm-read-results">
              <div>
                <p className="eyebrow">Step 3</p>
                <h3>Check read access</h3>
              </div>
              <p className="muted">
                Check one response for clients and one for current jobs. The check saves counts and
                its outcome without saving client or job details.
              </p>
              {choices.length > 0 && (
                <p className="muted">
                  Complete the pending practice selection before checking access.
                </p>
              )}
              {lastProof?.status === 'running' && (
                <div className="message warning">
                  The previous check has no completion recorded. Refresh status before starting
                  another check.
                </div>
              )}
              {lastProof?.status === 'failed' && (
                <div className="message warning">
                  <strong>The last check did not complete.</strong>{' '}
                  {xpmProblemMessage(lastProof.error_code ?? 'FAILED')}
                  <span className="xpm-read-time">
                    {formatXpmTime(lastProof.finished_at ?? lastProof.started_at)}
                  </span>
                </div>
              )}
              {lastProof?.status === 'completed' && (
                <div className="xpm-read-proof-result" role="status">
                  <strong>Last read check passed for this connection</strong>
                  <dl>
                    <div>
                      <dt>Clients in response</dt>
                      <dd>{lastProof.client_count}</dd>
                    </div>
                    <div>
                      <dt>Current jobs in response</dt>
                      <dd>{lastProof.job_count}</dd>
                    </div>
                  </dl>
                  <time dateTime={new Date(lastProof.finished_at!).toISOString()}>
                    {formatXpmTime(lastProof.finished_at!)}
                  </time>
                  <p>
                    These counts describe the responses checked and may not cover every client or
                    job.
                  </p>
                </div>
              )}
              {data.latestProof && !lastProof && (
                <p className="muted">
                  An earlier check is retained for a previous connection. It does not confirm read
                  access for the current selection.
                </p>
              )}
              <button
                className="button gold"
                disabled={remoteBlocked || !canCheck}
                onClick={() => onAction('proof')}
              >
                {busy === 'proof' ? 'Checking access…' : 'Check read access'}
              </button>
              <p className="muted xpm-read-note">
                Each check starts only when you click. Time submission and a full practice import
                are separate steps.
              </p>
            </section>
          </div>

          <section className="panel xpm-read-removal">
            <details>
              <summary>Remove the connection saved in Timekeeper</summary>
              <p>
                This clears saved XPM access and unfinished sign-ins in Timekeeper. Your consent at
                Xero and past check records remain. It is available even when connection checks are
                turned off.
              </p>
              <label className="xpm-read-checkbox">
                <input
                  type="checkbox"
                  checked={props.disconnectConfirmed}
                  disabled={Boolean(busy) || !props.csrfReady}
                  onChange={(event) => props.onDisconnectConfirmation(event.target.checked)}
                />
                I confirm removal of the connection saved in Timekeeper.
              </label>
              <button
                className="button secondary"
                disabled={Boolean(busy) || !props.csrfReady || !props.disconnectConfirmed}
                onClick={() => onAction('disconnect')}
              >
                {busy === 'disconnect' ? 'Removing…' : 'Remove saved connection'}
              </button>
            </details>
          </section>
        </>
      )}
    </div>
  );
}

export function XpmReadSetup({ csrf }: { csrf: string }) {
  const api = useMemo(
    () => createXpmReadApi(csrf, typeof window === 'undefined' ? '' : window.location.origin),
    [csrf],
  );
  const [data, setData] = useState<XpmReadStatus | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [fresh, setFresh] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [callbackProblem, setCallbackProblem] = useState(() =>
    typeof window === 'undefined' ? null : xpmCallbackMessage(window.location.search),
  );
  const [selection, setSelection] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [disconnectConfirmed, setDisconnectConfirmed] = useState(false);
  const [retryUntil, setRetryUntil] = useState(0);
  const [now, setNow] = useState(Date.now);
  const active = useRef(false);
  const mounted = useRef(false);

  const applyStatus = useCallback((status: XpmReadStatus) => {
    setData(status);
    setFresh(true);
    setSelection('');
    setConfirmation('');
    setDisconnectConfirmed(false);
  }, []);

  const run = useCallback(
    async (action: Action, perform?: () => Promise<unknown>) => {
      if (active.current) return;
      active.current = true;
      setBusy(action);
      setProblem('');
      setNotice('');
      let completed = false;
      let leaving = false;
      try {
        if (action === 'connect') {
          setCallbackProblem(null);
          const destination = await api.connect();
          if (mounted.current) {
            window.location.assign(destination);
            leaving = true;
          }
          return;
        }
        if (perform) {
          await perform();
          completed = true;
        }
        const status = await api.status();
        if (mounted.current) {
          applyStatus(status);
          setNow(Date.now());
          setNotice(
            action === 'select'
              ? 'Practice confirmed. You can now check read access.'
              : action === 'proof'
                ? 'The read-access check completed.'
                : action === 'disconnect'
                  ? 'Saved XPM access was removed from Timekeeper. Your consent at Xero remains.'
                  : 'Status refreshed.',
          );
        }
      } catch (error) {
        if (!mounted.current) return;
        setFresh(false);
        setProblem(
          completed
            ? 'The action completed, but its latest status could not be loaded. Refresh status to see the result.'
            : error instanceof XpmReadApiError
              ? error.message
              : xpmProblemMessage('FAILED'),
        );
        if (error instanceof XpmReadApiError && error.retryAt) setRetryUntil(error.retryAt);
        // One local status read reconciles an uncertain response. Never retry a mutation.
        if (action !== 'refresh') {
          try {
            const status = await api.status();
            if (mounted.current) applyStatus(status);
          } catch {
            /* Keep the refresh-required state. */
          }
        }
      } finally {
        if (!leaving) {
          active.current = false;
          if (mounted.current) setBusy(null);
        }
      }
    },
    [api, applyStatus],
  );

  useEffect(() => {
    mounted.current = true;
    void run('refresh');
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [run]);

  const selectedStillAvailable = Boolean(
    data && pendingPracticeChoices(data, now).some((choice) => choice.key === selection),
  );
  useEffect(() => {
    if (selection && !selectedStillAvailable) {
      setSelection('');
      setConfirmation('');
    }
  }, [selection, selectedStillAvailable]);

  function onAction(action: Action) {
    if (action === 'refresh') {
      void run('refresh');
      return;
    }
    if (!csrf || active.current) return;
    if (action === 'disconnect') {
      if (disconnectConfirmed) void run(action, () => api.disconnect());
      return;
    }
    if (
      !data ||
      !fresh ||
      !data.enabled ||
      !data.configured ||
      Math.max(retryUntil, data.connection?.throttleUntil ?? 0) > Date.now()
    )
      return;
    if (action === 'connect') {
      void run(action);
      return;
    }
    if (action === 'select') {
      const input = confirmedXpmPractice(data, selection, confirmation, Date.now());
      if (input) void run(action, () => api.selectPractice(input));
    } else {
      const input = xpmProofRequest(data, Date.now(), retryUntil);
      if (input) void run(action, () => api.proof(input));
    }
  }

  return (
    <XpmReadSetupView
      data={data}
      now={now}
      busy={busy}
      fresh={fresh}
      csrfReady={Boolean(csrf)}
      problem={problem}
      notice={notice}
      callbackProblem={callbackProblem}
      retryUntil={retryUntil}
      selection={selection}
      confirmation={confirmation}
      disconnectConfirmed={disconnectConfirmed}
      onAction={onAction}
      onSelection={(value) => {
        setSelection(value);
        setConfirmation('');
      }}
      onConfirmation={setConfirmation}
      onDisconnectConfirmation={setDisconnectConfirmed}
    />
  );
}

export default XpmReadSetup;
