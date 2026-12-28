import { useCallback, useEffect, useRef, useState } from 'react';
import XpmCatalogueSetup from './XpmCatalogueSetup';
import XpmTimeSetup from './XpmTimeSetup';
import {
  runtimeStatusSchema,
  verifiedRuntimeAuthorisationUrl,
  xpmRequest,
  type XpmRuntimeStatus,
} from './xpm-runtime-api';
import './xpm-read.css';

export default function XpmRuntimeSetup({
  csrf,
  onCatalogueChanged,
}: {
  csrf: string;
  onCatalogueChanged: () => Promise<void> | void;
}) {
  const [data, setData] = useState<XpmRuntimeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [permissionsConfirmed, setPermissionsConfirmed] = useState(false);
  const [selection, setSelection] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [disconnectConfirmed, setDisconnectConfirmed] = useState(false);
  const [resetConfirmed, setResetConfirmed] = useState(false);
  const working = useRef(false);
  const refresh = useCallback(async () => {
    const result = runtimeStatusSchema.safeParse(await xpmRequest('/api/xpm/status', csrf));
    if (!result.success) throw new Error('The runtime connection response could not be verified.');
    setPermissionsConfirmed(false);
    setResetConfirmed(false);
    setData(result.data);
  }, [csrf]);
  useEffect(() => {
    void refresh().catch((error: unknown) =>
      setProblem(error instanceof Error ? error.message : 'Connection status is unavailable.'),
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
        error instanceof Error ? error.message : 'The connection action could not be completed.',
      );
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const choices = (data?.pending ?? [])
    .filter((item) => item.expiresAt > Date.now())
    .flatMap((item) =>
      item.choices.map((choice) => ({
        ...choice,
        pendingId: item.pendingId,
        key: `${item.pendingId}:${choice.tenantId}`,
      })),
    );
  const selected = choices.find((item) => item.key === selection);
  const ready = Boolean(data?.enabled && data.configured);
  const readOnly = data?.readOnly === true;
  const params = new URLSearchParams(window.location.search);
  const callbackError = params.get('xpm_error');
  const resetComplete = params.get('xpm_reset') === 'complete';
  return (
    <div className="xpm-read-setup" aria-busy={busy}>
      <section className="panel">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Practice Manager</p>
            <h2>
              {readOnly
                ? 'Connect clients, jobs and groups'
                : 'Connect, review the catalogue and prepare time exports'}
            </h2>
          </div>
          <button className="button secondary" disabled={busy} onClick={() => void act(refresh)}>
            Refresh connection
          </button>
        </div>
        {data && (
          <p className="muted">
            {readOnly
              ? 'This connection reads Xero Practice Manager clients, groups and jobs. Time stays in Timekeeper. Sending time to Xero is disabled.'
              : 'Timekeeper keeps local time and Friday reports. Connecting grants client, job and staff reads plus time access. Catalogue changes and time sends remain separate administrator actions.'}
          </p>
        )}
        {resetComplete && (
          <p className="message success" role="status">
            Xero confirmed revocation. Connect again with Practice Manager permissions.
          </p>
        )}
        {callbackError && (
          <p className="message warning">
            Xero sign-in did not complete. Refresh status and check the runtime app permissions
            before starting again.
          </p>
        )}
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
        {!data ? (
          <p>Loading runtime connection status…</p>
        ) : !data.enabled ? (
          <p className="message warning">
            The runtime integration is turned off for this deployment. Local timekeeping remains
            available.
          </p>
        ) : !data.configured ? (
          <p className="message warning">
            The runtime OAuth client, callback and encryption key must be configured before sign-in.
            Credentials are never entered on this screen.
          </p>
        ) : (
          <p>
            Connection:{' '}
            <strong>
              {data.connection?.reconnectRequired
                ? 'Reconnect required'
                : data.connection?.connected
                  ? 'Practice selected'
                  : 'Ready to connect'}
            </strong>
          </p>
        )}
        {data?.connection?.connected && (
          <div className="xpm-read-practice">
            <strong>{data.connection.tenantName ?? 'Selected practice'}</strong>
            <span>Practice UUID</span>
            <code>{data.connection.tenantId}</code>
            <small>
              {readOnly
                ? 'Read-only Practice Manager connection.'
                : 'A selected practice is not evidence that time export semantics have been verified.'}
            </small>
          </div>
        )}
        {data && (
          <label>
            <input
              type="checkbox"
              checked={permissionsConfirmed}
              onChange={(event) => setPermissionsConfirmed(event.target.checked)}
            />{' '}
            {readOnly
              ? 'I approve read-only access to Practice Manager clients, groups and jobs.'
              : 'I approve client, job, staff and reviewed-time permissions for this runtime app.'}
          </label>
        )}
        <button
          className="button gold"
          disabled={busy || !ready || !permissionsConfirmed}
          onClick={() =>
            void act(async () => {
              const result = await xpmRequest<{ authorisationUrl: string }>(
                '/api/xpm/oauth/start',
                csrf,
                { permissionsConfirmed: true, ...(readOnly ? { catalogueOnly: true } : {}) },
              );
              window.location.assign(
                verifiedRuntimeAuthorisationUrl(
                  result.authorisationUrl,
                  window.location.origin,
                  readOnly,
                ),
              );
            })
          }
        >
          {readOnly ? 'Connect read-only with Xero' : 'Connect runtime app with Xero'}
        </button>
        {data?.resetConsentAvailable && !data.connection?.connected && (
          <div className="panel">
            <h3>Reset previous Xero consent</h3>
            <p>
              This recovery action can revoke this Xero user's grant and remove all of their
              connections to this app. It does not delete the app, other apps or local timesheets.
              Use only after confirming no other workflow relies on these connections.
            </p>
            <label>
              <input
                type="checkbox"
                checked={resetConfirmed}
                onChange={(event) => setResetConfirmed(event.target.checked)}
              />{' '}
              I authorise revocation if Xero returns the known extra Accounting permissions.
            </label>
            <button
              className="button secondary"
              disabled={busy || !ready || !permissionsConfirmed || !resetConfirmed}
              onClick={() =>
                void act(async () => {
                  const result = await xpmRequest<{ authorisationUrl: string }>(
                    '/api/xpm/oauth/start',
                    csrf,
                    { permissionsConfirmed: true, resetConsent: true },
                  );
                  const destination = verifiedRuntimeAuthorisationUrl(
                    result.authorisationUrl,
                    window.location.origin,
                  );
                  window.location.assign(destination);
                })
              }
            >
              Authorise and reset old consent
            </button>
          </div>
        )}
        {choices.length > 0 && (
          <div className="panel">
            <h3>Confirm the practice</h3>
            <label>
              Practice
              <select
                value={selection}
                onChange={(event) => {
                  setSelection(event.target.value);
                  setConfirmation('');
                }}
              >
                <option value="">Choose the intended practice</option>
                {choices.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.tenantName ?? 'Name unavailable'} · {item.tenantId}
                  </option>
                ))}
              </select>
            </label>
            {selected && (
              <label>
                Type this practice UUID: <code>{selected.tenantId}</code>
                <input
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  autoComplete="off"
                />
              </label>
            )}
            <button
              className="button primary"
              disabled={busy || !selected || confirmation.trim() !== selected.tenantId}
              onClick={() =>
                void act(async () => {
                  await xpmRequest('/api/xpm/practice', csrf, {
                    pendingId: selected!.pendingId,
                    tenantId: selected!.tenantId,
                    confirmation: selected!.tenantId,
                  });
                  setSelection('');
                  setConfirmation('');
                  await refresh();
                  setNotice(
                    readOnly
                      ? 'Practice confirmed. Open Client groups to sync the directory.'
                      : 'Practice confirmed. Review catalogue mappings before switching the source.',
                  );
                })
              }
            >
              Confirm selected practice
            </button>
          </div>
        )}
        <details>
          <summary>Runtime permissions and local disconnect</summary>
          <ul>
            {data?.allowedScopes.map((scope) => (
              <li key={scope}>
                <code>{scope}</code>
              </li>
            ))}
          </ul>
          <p>
            Disconnect removes stored runtime tokens and pending sign-ins. It leaves local records,
            history and Xero consent unchanged.
          </p>
          <label>
            <input
              type="checkbox"
              checked={disconnectConfirmed}
              onChange={(event) => setDisconnectConfirmed(event.target.checked)}
            />{' '}
            Confirm removal of runtime credentials
          </label>
          <button
            className="button secondary"
            disabled={busy || !disconnectConfirmed}
            onClick={() =>
              void act(async () => {
                await xpmRequest('/api/xpm/disconnect', csrf, { confirmation: true });
                setDisconnectConfirmed(false);
                await refresh();
                setNotice('Stored runtime credentials were removed.');
              })
            }
          >
            Disconnect runtime connection
          </button>
        </details>
      </section>
      <XpmCatalogueSetup csrf={csrf} runtime={data} onChanged={onCatalogueChanged} />
      {data && !readOnly && <XpmTimeSetup csrf={csrf} runtime={data} />}
    </div>
  );
}
