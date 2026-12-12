import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDuration, localDate, todayBrisbane } from './format';
import { xpmRequest, type XpmRuntimeStatus } from './xpm-runtime-api';

type TaskKind = 'job-task-instance' | 'generic-task';
interface Target {
  revision: number;
  paused: number;
  tenant_id: string | null;
  connection_revision: number | null;
  cutover_at: number | null;
  time_zone: string | null;
  task_input_kind: TaskKind | null;
  task_read_kind: TaskKind | null;
  contract_evidence_ref: string | null;
  throttle_until: number;
}
interface Delivery {
  id: string;
  entry_id: string;
  tenant_id: string;
  state: string;
  attempts: number;
  remote_time_uuid: string | null;
  remote_invoice_task_uuid?: string | null;
  last_error_code: string | null;
  approved_at: number;
  accepted_at: number | null;
  source_drift?: number;
  acceptance_mode?: string | null;
}
interface StaffMapping {
  user_id: string;
  staff_uuid: string;
  revision: number;
}
interface TaskMapping {
  job_id: string;
  job_task_uuid: string;
  generic_task_uuid: string;
  billable: number;
  revision: number;
}
interface Setup {
  enabled: boolean;
  target: Target | null;
  deliveries: Delivery[];
  staffMappings?: StaffMapping[];
  taskMappings?: TaskMapping[];
  receipts?: {
    delivery_id: string;
    tenant_id: string;
    remote_time_uuid: string;
    source: string;
    received_at: number;
  }[];
  localUsers: { id: string; name: string; email: string }[];
  localJobs: {
    id: string;
    name: string;
    clientId: string;
    clientName: string;
    jobNumber: string;
  }[];
}
interface Staff {
  uuid: string;
  name: string;
  email: string | null;
}
interface Task {
  uuid: string;
  taskUuid: string;
  name: string;
  billable: boolean;
  completed: boolean;
}
interface RemoteJob {
  uuid: string;
  jobNumber: string;
  name: string;
  tasks: Task[];
}
interface ReviewEntry {
  id: string;
  userId: string;
  userName: string;
  clientName: string;
  jobName: string;
  jobId: string;
  startAt: number;
  endAt: number;
  durationMs: number;
  billable: number;
  clientDescription: string;
  revision: number;
  deliveryState: string | null;
}
interface Preview {
  entryId: string;
  jobTaskUuid: string;
  previewHash: string;
  staffUuid: string;
  expectedBillable: boolean;
  exactDurationMs: number;
  roundingDeltaSeconds: number;
  payload: {
    job: string;
    taskUuid: string;
    staffUuid: string;
    date: string;
    minutes: number;
    note: string;
  };
}
const when = (value: number) =>
  new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Brisbane',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(value);

export default function XpmTimeSetup({
  csrf,
  runtime,
}: {
  csrf: string;
  runtime: XpmRuntimeStatus | null;
}) {
  const [data, setData] = useState<Setup | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const working = useRef(false);
  const [targetForm, setTargetForm] = useState({
    cutover: '',
    timeZone: 'Australia/Brisbane',
    taskInputKind: '',
    taskReadKind: '',
    evidence: '',
    confirmation: '',
    evidenceConfirmed: false,
  });
  const [unpauseConfirmed, setUnpauseConfirmed] = useState(false);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [localUserId, setLocalUserId] = useState('');
  const [staffUuid, setStaffUuid] = useState('');
  const [localJobId, setLocalJobId] = useState('');
  const [job, setJob] = useState<RemoteJob | null>(null);
  const [mappingTask, setMappingTask] = useState('');
  const [range, setRange] = useState({
    from: localDate(new Date(Date.now() - 35 * 86400000).toISOString()),
    to: todayBrisbane(),
  });
  const [entries, setEntries] = useState<ReviewEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [entry, setEntry] = useState<ReviewEntry | null>(null);
  const [entryJob, setEntryJob] = useState<RemoteJob | null>(null);
  const [entryTask, setEntryTask] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [approveConfirmed, setApproveConfirmed] = useState(false);
  const [reviewDelivery, setReviewDelivery] = useState<Delivery | null>(null);
  const [remoteUuid, setRemoteUuid] = useState('');
  const [reason, setReason] = useState('');
  const refresh = useCallback(async () => {
    setData(await xpmRequest<Setup>('/api/xpm-time/setup', csrf));
  }, [csrf]);
  useEffect(() => {
    void refresh().catch((error: unknown) =>
      setProblem(error instanceof Error ? error.message : 'Time delivery status is unavailable.'),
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
        error instanceof Error
          ? error.message
          : 'The time operation could not be confirmed. Refresh delivery status before another action.',
      );
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function loadEntries() {
    const result = await xpmRequest<{ entries: ReviewEntry[]; truncated: boolean }>(
      `/api/xpm-time/entries?${new URLSearchParams(range)}`,
      csrf,
    );
    setEntries(result.entries);
    setTruncated(result.truncated);
  }
  const target = data?.target;
  const connection = runtime?.connection;
  const connected = Boolean(
    runtime?.enabled &&
    runtime.configured &&
    connection?.connected &&
    !connection.reconnectRequired,
  );
  const sameTarget = Boolean(
    connected &&
    target?.tenant_id === connection?.tenantId &&
    target?.connection_revision === connection?.revision,
  );
  const active = Boolean(
    data?.enabled && sameTarget && target && !target.paused && target.throttle_until <= Date.now(),
  );
  async function configure(event: FormEvent) {
    event.preventDefault();
    if (!target || !targetForm.evidenceConfirmed) return;
    await act(async () => {
      const cutoverAt = Date.parse(`${targetForm.cutover}:00+10:00`);
      if (!Number.isFinite(cutoverAt))
        throw new Error('Choose the explicit Brisbane cutover date and time.');
      await xpmRequest('/api/xpm-time/target', csrf, {
        expectedRevision: target.revision,
        confirmedTenantId: targetForm.confirmation.trim(),
        cutoverAt,
        timeZone: targetForm.timeZone,
        taskInputKind: targetForm.taskInputKind,
        taskReadKind: targetForm.taskReadKind,
        contractEvidenceRef: targetForm.evidence.trim(),
        liveEvidenceConfirmed: true,
      });
      setUnpauseConfirmed(false);
      setPreview(null);
      await refresh();
      setNotice('The reviewed time target is saved and paused. No time has been sent.');
    });
  }
  return (
    <section className="panel" aria-busy={busy}>
      <div className="section-heading">
        <div>
          <p className="eyebrow">Reviewed time export</p>
          <h3>Map staff and tasks, then review each delivery</h3>
        </div>
        <button className="button secondary" disabled={busy} onClick={() => void act(refresh)}>
          Refresh time status
        </button>
      </div>
      <p className="muted">
        Friday locking and local reports stay in place. Only locked, completed client/job entries
        can be approved. Approval queues an immutable payload; sending is a separate action.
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
      {!data ? (
        <p>Loading time-delivery status…</p>
      ) : !data.enabled ? (
        <p className="message warning">
          XPM time operations are turned off for this deployment. No XPM time send is scheduled
          automatically.
        </p>
      ) : (
        <>
          <p>
            Delivery control:{' '}
            <strong>{target?.paused ? 'Paused' : 'Enabled for explicit sends'}</strong>
            {target?.cutover_at !== null &&
              target?.cutover_at !== undefined &&
              ` · Cutover ${when(target.cutover_at)} Brisbane`}
          </p>
          {target?.tenant_id && !sameTarget && (
            <p className="message warning">
              The saved time target differs from the current runtime connection. Review a new target
              before continuing.
            </p>
          )}
          <details open={!target?.tenant_id}>
            <summary>Review the live-verified time contract and cutover</summary>
            <p>
              Documentation and local tests cannot prove your practice’s task UUID, work-date,
              rounding, note or billability behavior. Record the evidence from an authorized
              disposable create and readback before enabling real sends. Changing this target leaves
              delivery paused and invalidates older approvals.
            </p>
            <form onSubmit={(event) => void configure(event)} className="xpm-read-grid">
              <label>
                Confirmed practice UUID
                <input
                  required
                  value={targetForm.confirmation}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, confirmation: event.target.value })
                  }
                  placeholder={connection?.tenantId ?? ''}
                />
              </label>
              <label>
                Cutover date and time (Brisbane)
                <input
                  required
                  type="datetime-local"
                  value={targetForm.cutover}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, cutover: event.target.value })
                  }
                />
              </label>
              <label>
                Verified practice time zone
                <input
                  required
                  value={targetForm.timeZone}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, timeZone: event.target.value })
                  }
                />
              </label>
              <label>
                Task UUID accepted by create
                <select
                  required
                  value={targetForm.taskInputKind}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, taskInputKind: event.target.value })
                  }
                >
                  <option value="">Choose from live evidence</option>
                  <option value="job-task-instance">Job-task instance UUID</option>
                  <option value="generic-task">Generic task UUID</option>
                </select>
              </label>
              <label>
                Task UUID returned by readback
                <select
                  required
                  value={targetForm.taskReadKind}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, taskReadKind: event.target.value })
                  }
                >
                  <option value="">Choose from live evidence</option>
                  <option value="job-task-instance">Job-task instance UUID</option>
                  <option value="generic-task">Generic task UUID</option>
                </select>
              </label>
              <label>
                Live verification evidence reference
                <input
                  required
                  maxLength={500}
                  value={targetForm.evidence}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, evidence: event.target.value })
                  }
                  placeholder="Reviewed test record or evidence location"
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={targetForm.evidenceConfirmed}
                  onChange={(event) =>
                    setTargetForm({ ...targetForm, evidenceConfirmed: event.target.checked })
                  }
                />{' '}
                I reviewed the live create/readback evidence for task identity, work date, minutes,
                notes and billability.
              </label>
              <button
                className="button primary"
                disabled={
                  busy ||
                  !connected ||
                  !targetForm.evidenceConfirmed ||
                  !targetForm.taskInputKind ||
                  !targetForm.taskReadKind ||
                  targetForm.confirmation.trim() !== connection?.tenantId
                }
              >
                Save reviewed target and keep paused
              </button>
            </form>
          </details>
          {target?.tenant_id && (
            <div className="xpm-read-toolbar">
              {target.paused ? (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={unpauseConfirmed}
                      onChange={(event) => setUnpauseConfirmed(event.target.checked)}
                    />{' '}
                    I confirm the recorded live evidence: {target.contract_evidence_ref}
                  </label>
                  <button
                    className="button gold"
                    disabled={busy || !sameTarget || !unpauseConfirmed}
                    onClick={() =>
                      void act(async () => {
                        await xpmRequest('/api/xpm-time/pause', csrf, {
                          expectedRevision: target.revision,
                          paused: false,
                          acknowledgeContractEvidence: true,
                        });
                        await refresh();
                        setNotice(
                          'Explicit time sends are enabled. Nothing is sent automatically.',
                        );
                      })
                    }
                  >
                    Enable explicit sends
                  </button>
                </>
              ) : (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await xpmRequest('/api/xpm-time/pause', csrf, {
                        expectedRevision: target.revision,
                        paused: true,
                      });
                      await refresh();
                    })
                  }
                >
                  Pause time sends
                </button>
              )}
            </div>
          )}
          <div className="xpm-read-grid">
            <section className="panel">
              <h4>Staff mapping</h4>
              <p>Email is a review hint. Select the exact person explicitly.</p>
              <button
                className="button secondary"
                disabled={busy || !connected}
                onClick={() =>
                  void act(async () => {
                    setStaff(
                      (await xpmRequest<{ staff: Staff[] }>('/api/xpm-time/staff', csrf)).staff,
                    );
                  })
                }
              >
                Read staff from XPM
              </button>
              <label>
                Timekeeper user
                <select
                  value={localUserId}
                  onChange={(event) => setLocalUserId(event.target.value)}
                >
                  <option value="">Choose user</option>
                  {data.localUsers.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name} · {user.email}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                XPM staff
                <select value={staffUuid} onChange={(event) => setStaffUuid(event.target.value)}>
                  <option value="">Choose staff record</option>
                  {staff.map((person) => (
                    <option key={person.uuid} value={person.uuid}>
                      {person.name}
                      {person.email ? ` · ${person.email}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="button primary"
                disabled={busy || !sameTarget || !localUserId || !staffUuid}
                onClick={() =>
                  void act(async () => {
                    const old = data.staffMappings?.find(
                      (mapping) => mapping.user_id === localUserId,
                    );
                    await xpmRequest('/api/xpm-time/mappings/staff', csrf, {
                      localUserId,
                      staffUuid,
                      expectedRevision: old?.revision ?? 0,
                    });
                    await refresh();
                    setNotice(
                      'Staff mapping reviewed. Existing approvals retain their original mapping revision.',
                    );
                  })
                }
              >
                Confirm staff mapping
              </button>
              <p>{data.staffMappings?.length ?? 0} staff mappings saved.</p>
            </section>
            <section className="panel">
              <h4>Job-task mapping</h4>
              <label>
                Reviewed Timekeeper job
                <select
                  value={localJobId}
                  onChange={(event) => {
                    setLocalJobId(event.target.value);
                    setJob(null);
                    setMappingTask('');
                  }}
                >
                  <option value="">Choose current XPM catalogue job</option>
                  {data.localJobs.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.clientName} · {item.name} ({item.jobNumber})
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="button secondary"
                disabled={busy || !connected || !localJobId}
                onClick={() =>
                  void act(async () => {
                    setJob(
                      (
                        await xpmRequest<{ job: RemoteJob }>(
                          `/api/xpm-time/jobs/${localJobId}/tasks`,
                          csrf,
                        )
                      ).job,
                    );
                  })
                }
              >
                Read this job’s tasks
              </button>
              <label>
                XPM job-task instance
                <select
                  value={mappingTask}
                  onChange={(event) => setMappingTask(event.target.value)}
                >
                  <option value="">Choose an incomplete task</option>
                  {job?.tasks
                    .filter((task) => !task.completed)
                    .map((task) => (
                      <option key={task.uuid} value={task.uuid}>
                        {task.name} · {task.billable ? 'billable' : 'non-billable'} ·{' '}
                        {task.uuid.slice(0, 8)}
                      </option>
                    ))}
                </select>
              </label>
              <button
                className="button primary"
                disabled={busy || !sameTarget || !localJobId || !mappingTask}
                onClick={() =>
                  void act(async () => {
                    const old = data.taskMappings?.find(
                      (mapping) =>
                        mapping.job_id === localJobId && mapping.job_task_uuid === mappingTask,
                    );
                    await xpmRequest('/api/xpm-time/mappings/tasks', csrf, {
                      localJobId,
                      jobTaskUuid: mappingTask,
                      expectedRevision: old?.revision ?? 0,
                    });
                    await refresh();
                    setNotice('Job-task mapping reviewed against the current catalogue.');
                  })
                }
              >
                Confirm job-task mapping
              </button>
              <p>{data.taskMappings?.length ?? 0} job-task mappings saved.</p>
            </section>
          </div>
          <section className="panel">
            <h4>Review locked time</h4>
            <div className="xpm-read-toolbar">
              <label>
                From
                <input
                  type="date"
                  value={range.from}
                  onChange={(event) => setRange({ ...range, from: event.target.value })}
                />
              </label>
              <label>
                Through
                <input
                  type="date"
                  value={range.to}
                  onChange={(event) => setRange({ ...range, to: event.target.value })}
                />
              </label>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void act(loadEntries)}
              >
                Load locked entries
              </button>
            </div>
            {truncated && (
              <p className="message warning">
                More than 200 entries match. Narrow the date range to review every entry.
              </p>
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Staff / work</th>
                    <th>Brisbane start</th>
                    <th>Time</th>
                    <th>Export</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((item) => (
                    <tr key={item.id}>
                      <td>
                        {item.userName}
                        <br />
                        {item.clientName} · {item.jobName}
                      </td>
                      <td>{when(item.startAt)}</td>
                      <td>
                        {formatDuration(item.durationMs)} ·{' '}
                        {item.billable ? 'Billable' : 'Non-billable'}
                      </td>
                      <td>
                        {item.deliveryState ?? (
                          <button
                            className="link-button"
                            disabled={busy || !sameTarget}
                            onClick={() =>
                              void act(async () => {
                                setEntry(item);
                                setEntryTask('');
                                setPreview(null);
                                setApproveConfirmed(false);
                                setEntryJob(
                                  (
                                    await xpmRequest<{ job: RemoteJob }>(
                                      `/api/xpm-time/jobs/${item.jobId}/tasks`,
                                      csrf,
                                    )
                                  ).job,
                                );
                              })
                            }
                          >
                            Review for XPM
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!entries.length && (
              <p className="empty">
                No loaded locked entries. Friday closure and audited amendments determine when time
                becomes eligible.
              </p>
            )}
            {entry && (
              <div className="panel">
                <h4>
                  {entry.userName} · {entry.clientName} / {entry.jobName}
                </h4>
                <p>
                  {when(entry.startAt)} · {formatDuration(entry.durationMs)} ·{' '}
                  {entry.billable ? 'Billable' : 'Non-billable'}
                </p>
                <p>{entry.clientDescription || 'No client-facing description'}</p>
                <label>
                  Reviewed task
                  <select
                    value={entryTask}
                    onChange={(event) => {
                      setEntryTask(event.target.value);
                      setPreview(null);
                      setApproveConfirmed(false);
                    }}
                  >
                    <option value="">Choose the task for this entry</option>
                    {entryJob?.tasks
                      .filter(
                        (task) =>
                          !task.completed &&
                          data.taskMappings?.some(
                            (mapping) =>
                              mapping.job_id === entry.jobId && mapping.job_task_uuid === task.uuid,
                          ),
                      )
                      .map((task) => (
                        <option key={task.uuid} value={task.uuid}>
                          {task.name} · {task.billable ? 'billable' : 'non-billable'}
                        </option>
                      ))}
                  </select>
                </label>
                <button
                  className="button primary"
                  disabled={busy || !entryTask || !sameTarget}
                  onClick={() =>
                    void act(async () => {
                      setPreview(
                        await xpmRequest<Preview>('/api/xpm-time/preview', csrf, {
                          entryId: entry.id,
                          jobTaskUuid: entryTask,
                        }),
                      );
                      setApproveConfirmed(false);
                    })
                  }
                >
                  Preview exact time payload
                </button>
                {preview && (
                  <div className="panel">
                    <h4>Approve this exact payload</h4>
                    <dl>
                      <dt>Job</dt>
                      <dd>{preview.payload.job}</dd>
                      <dt>Work date</dt>
                      <dd>{preview.payload.date}</dd>
                      <dt>Minutes</dt>
                      <dd>
                        {preview.payload.minutes} ({preview.roundingDeltaSeconds >= 0 ? '+' : ''}
                        {preview.roundingDeltaSeconds} seconds rounding)
                      </dd>
                      <dt>Billability expected from task</dt>
                      <dd>{preview.expectedBillable ? 'Billable' : 'Non-billable'}</dd>
                      <dt>Staff</dt>
                      <dd>
                        {staff.find((person) => person.uuid === preview.staffUuid)?.name ??
                          preview.staffUuid}
                      </dd>
                      <dt>Client-facing note</dt>
                      <dd>{preview.payload.note || 'Empty'}</dd>
                    </dl>
                    <p>Internal notes are excluded. This approval does not send time.</p>
                    <label>
                      <input
                        type="checkbox"
                        checked={approveConfirmed}
                        onChange={(event) => setApproveConfirmed(event.target.checked)}
                      />{' '}
                      I approve this reviewed practice, person, task, date, minutes and note.
                    </label>
                    <button
                      className="button gold"
                      disabled={busy || !approveConfirmed}
                      onClick={() =>
                        void act(async () => {
                          await xpmRequest('/api/xpm-time/approve', csrf, {
                            entryId: preview.entryId,
                            jobTaskUuid: preview.jobTaskUuid,
                            previewHash: preview.previewHash,
                          });
                          setPreview(null);
                          setEntry(null);
                          await refresh();
                          await loadEntries();
                          setNotice(
                            'Approved and queued. Use the separate Send once action after reviewing delivery status.',
                          );
                        })
                      }
                    >
                      Approve and queue
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
          <section className="panel">
            <h4>Delivery and reconciliation</h4>
            <p>
              An uncertain result is never automatically reposted. Verify an existing XPM time UUID
              to reconcile it.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Approval</th>
                    <th>State</th>
                    <th>XPM time UUID</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.deliveries.map((delivery) => (
                    <tr key={delivery.id}>
                      <td>
                        {when(delivery.approved_at)}
                        <br />
                        Entry {delivery.entry_id.slice(0, 8)}
                      </td>
                      <td>
                        {delivery.state}
                        {delivery.last_error_code && <small> · {delivery.last_error_code}</small>}
                        {delivery.source_drift === 1 && (
                          <small>
                            {' '}
                            · Local time changed after approval; review the recorded reconciliation.
                          </small>
                        )}
                        {delivery.acceptance_mode === 'manual-reconciliation' && (
                          <small> · Manually reconciled</small>
                        )}
                      </td>
                      <td>
                        {delivery.remote_time_uuid ?? 'No confirmed UUID'}
                        {delivery.remote_invoice_task_uuid && (
                          <small>
                            <br />
                            XPM invoice-task link: {delivery.remote_invoice_task_uuid}
                          </small>
                        )}
                        {delivery.state === 'accepted' && (
                          <small>
                            <br />
                            Invoice and payment status: unverified
                          </small>
                        )}
                      </td>
                      <td>
                        {delivery.attempts === 0 && delivery.state === 'queued' && (
                          <button
                            className="button primary compact"
                            disabled={busy || !active}
                            onClick={() => {
                              if (
                                window.confirm(
                                  `Send approved delivery ${delivery.id} to the confirmed Practice Manager practice once?`,
                                )
                              )
                                void act(async () => {
                                  const result = await xpmRequest<{ state: string }>(
                                    `/api/xpm-time/deliveries/${delivery.id}/send`,
                                    csrf,
                                    { confirmation: delivery.id },
                                  );
                                  await refresh();
                                  setNotice(
                                    `Delivery state: ${result.state}. Check the recorded result before another action.`,
                                  );
                                });
                            }}
                          >
                            Send once
                          </button>
                        )}
                        {delivery.state !== 'cancelled' && delivery.state !== 'accepted' && (
                          <button
                            className="link-button"
                            disabled={busy}
                            onClick={() => {
                              setReviewDelivery(delivery);
                              setRemoteUuid(
                                delivery.remote_time_uuid ??
                                  data.receipts?.find(
                                    (receipt) =>
                                      receipt.delivery_id === delivery.id &&
                                      receipt.source === 'create',
                                  )?.remote_time_uuid ??
                                  '',
                              );
                              setReason('');
                            }}
                          >
                            {delivery.attempts === 0 ? 'Cancel unsent' : 'Verify existing record'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!data.deliveries.length && <p>No approved deliveries yet.</p>}
            <p className="muted">
              A verified time receipt confirms the saved XPM time record. An invoice-task link is
              shown when XPM returns one. Invoice creation, invoice status and payments have not
              been verified by this connection.
            </p>
            {reviewDelivery && (
              <div className="panel">
                <h4>
                  {reviewDelivery.attempts === 0
                    ? 'Cancel unsent approval'
                    : 'Reconcile without reposting'}
                </h4>
                <p>
                  Delivery {reviewDelivery.id} · {reviewDelivery.state}
                </p>
                {reviewDelivery.state === 'blocked' && (
                  <p>
                    The unsent review is blocked. Cancel it, resolve the recorded reason and approve
                    a fresh preview before sending.
                  </p>
                )}
                {reviewDelivery.attempts > 0 &&
                  data.receipts?.some((receipt) => receipt.delivery_id === reviewDelivery.id) && (
                    <div>
                      <p>Recorded UUID evidence (each still requires verified readback):</p>
                      <ul>
                        {data.receipts
                          .filter((receipt) => receipt.delivery_id === reviewDelivery.id)
                          .map((receipt, index) => (
                            <li key={`${receipt.remote_time_uuid}:${index}`}>
                              {receipt.remote_time_uuid} · {receipt.source} ·{' '}
                              {when(receipt.received_at)}
                            </li>
                          ))}
                      </ul>
                    </div>
                  )}
                {reviewDelivery.attempts > 0 && (
                  <label>
                    Existing XPM time UUID
                    <input
                      value={remoteUuid}
                      onChange={(event) => setRemoteUuid(event.target.value)}
                      autoComplete="off"
                    />
                  </label>
                )}
                <label>
                  Review reason
                  <textarea
                    maxLength={500}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </label>
                <button
                  className="button secondary"
                  disabled={
                    busy ||
                    reason.trim().length < 5 ||
                    (reviewDelivery.attempts > 0 && !remoteUuid.trim())
                  }
                  onClick={() =>
                    void act(async () => {
                      const action = reviewDelivery.attempts === 0 ? 'cancel' : 'reconcile';
                      await xpmRequest(
                        `/api/xpm-time/deliveries/${reviewDelivery.id}/${action}`,
                        csrf,
                        {
                          reason: reason.trim(),
                          ...(reviewDelivery.attempts > 0
                            ? { remoteTimeUuid: remoteUuid.trim() }
                            : {}),
                        },
                      );
                      setReviewDelivery(null);
                      await refresh();
                      setNotice(
                        action === 'cancel'
                          ? 'The unsent approval was cancelled.'
                          : 'Existing remote record readback completed. Check the updated delivery state.',
                      );
                    })
                  }
                >
                  {reviewDelivery.attempts === 0
                    ? 'Cancel this unsent approval'
                    : 'Read and verify existing XPM record'}
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </section>
  );
}
