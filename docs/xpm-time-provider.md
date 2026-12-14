# XPM reviewed time delivery

This backend supplies strict staff/job-task discovery, immutable approval snapshots, one create attempt per approved delivery, UUID readback and explicit read-only recovery. It does not enable a deployment, perform consent or prove a live XPM write contract. The [published contract and unresolved semantics](./xpm-write-contract.md) remain the acceptance checklist.

## Integration boundary

The module is `server/xpm-time`. Its environment is `{ DB, XPM_TIME_ENABLED? }`; the exact string `true` is required for its services. The migration creates a paused, unconfigured target. Configure and approve are separate from unpause and dispatch. There is no scheduler, automatic send, automatic POST retry, update or delete implementation.

Apply catalogue migration **0014**, delivery migration **0015** and runtime authorisation migration **0016** before wiring the service. The runtime OAuth connection is separate from the original counts-only read proof. A server-held `TimeAuth` includes the verified `PRACTICEMANAGER` tenant, connection UUID/revision, token and scopes. Tokens must never come from request JSON or be returned to the browser. Required resources are `practicemanager.job.read`, `practicemanager.staff.read` and `practicemanager.time`; the isolated allowlist also permits client read and the existing identity/offline scopes. Accounting/HQ or broader write grants are rejected.

Use the normal authenticated administrator and CSRF middleware for every exposed action. The service independently requires an administrator actor. The router must resolve authentication through the runtime OAuth service and pass `resolveAuth` to dispatch/reconciliation. Dispatch re-resolves credentials before the create fence; SQL also checks the live `xpm_connection` tenant, connection revision, connected state and reconnect status. Credential refresh uses its separate token revision and does not invalidate an approval by itself.

| Operation                  | Export and review boundary                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discover staff/tasks       | `listStaff`, `readJobTasks`: fixed GET paths, explicit projections, bounded JSON, exact successful envelope, distinct job-task/generic task UUIDs                                         |
| Record the delivery target | `configureTarget`: explicit practice confirmation, cutover, practice time zone, request/readback task UUID meanings and a recorded live evidence reference; always leaves delivery paused |
| Pause/unpause              | `setTimePaused`: explicit administrator action; unpause requires acknowledgement of the recorded contract evidence                                                                        |
| Review mappings            | `reviewStaffMapping`, `reviewTaskMapping`: exact returned UUIDs and optimistic mapping revisions; no name/email auto-matching                                                             |
| Preview and approve        | `previewDelivery`, `approveDelivery`: fresh preview hash, immutable source/mapping/payload snapshots; approval only queues local work                                                     |
| Send once                  | `dispatchDelivery`: explicit delivery ID, lease, current connection/catalogue/source checks, durable attempt marker, one POST, receipt then UUID GET                                      |
| Recover                    | `reconcileDelivery`: explicit candidate UUID and reason; only GET, exact approved-field comparison, unique remote ownership                                                               |
| Cancel                     | `cancelUnsent`: only queued/blocked records with no possible POST attempt                                                                                                                 |
| Status                     | `timeStatus`: target, mapping revisions, most recent 100 deliveries and 100 receipts; these limits are not a complete history report                                                      |

Bare discovery routes must call `recordProviderPause` on resource errors with `retryAfterSeconds`. Mapping, dispatch and reconciliation services call it themselves. It preserves longer pauses and fences both runtime/time controls to the observed practice/connection revision. OAuth owns token-endpoint pauses. No route should loop or sleep through a provider pause.

## Identity, source and rounding

A task mapping requires the promoted catalogue's client/job crosswalk, current active run and generation. The local job's client must equal the client crosswalk; the provider job UUID, client UUID and human job number must match those links. Merely finding an active local job is insufficient. A fresh provider read must return the selected incomplete job-task instance and its generic task UUID. Both identifiers are retained.

Configuration records **request task ID meaning and readback task ID meaning separately**. The implementation never guesses which of the two identifiers XPM expects. Recording an evidence reference is an administrator attestation; it does not independently verify the live semantics or make a fixture a successful live test.

Only locked, completed client/job entries on or after the reviewed cutover qualify. The service derives the work date from the explicitly configured practice time zone and requires the whole entry to lie within that local calendar date. Cross-midnight entries must be split first. Whole minutes use the existing lineage rounding policy: round the cumulative duration through the segment, then subtract the rounded cumulative prior duration. Zero-minute allocations and values outside the initial 1–1,440-minute policy fail; these bounds are application policy, not a claimed XPM limit.

The preview exposes the exact duration, approved minutes and rounding difference before approval. Only the client-facing description is eligible for the XPM `note`; the internal `notes` column is never selected. Task billability must equal the local classification. The outgoing body contains only `job`, `taskUuid`, `staffUuid`, `date`, `minutes` and `note`; no unsupported billable override, caller-generated time UUID, external ID or idempotency key is added.

Approval freezes the source revision and fingerprint, mapping revisions, job/client/task/staff identities, catalogue generation/run, target revision and payload hash. Transactional checks repeat those relationships when approving and immediately before the one POST marker. A concurrent disconnect, pause, changed catalogue, changed mapping, changed source or expired lease prevents that POST.

## Delivery and recovery

`queued → leased → sending → awaiting_readback → accepted` is the normal path. The transition to `sending` durably sets `attempts = 1` **before** calling Xero. The database disallows decreasing this value. A crash after that transition may mean the POST reached Xero, so it is never considered safe to repost.

Pre-write failures become `blocked`, with no attempt recorded. They may be explicitly cancelled and reviewed again. A timeout, HTTP/domain error, malformed create response, lost lease or unreadable/mismatched readback after the attempt becomes `uncertain`. A POST 429 is conservatively uncertain as well as recording its retry pause; waiting does not make a second create safe. HTTP 200 alone is insufficient: XPM can return a domain `ERROR` envelope.

A successful create response supplies only a receipt UUID, which is saved before the separate canonical GET. An append-only receipt survives a lost lease or remote-UUID uniqueness conflict. Acceptance requires matching the approved job, expected task reference, staff, work date, minutes, note and billability. Raw provider bodies/error descriptions and tokens are not stored in delivery errors. Invoice-task linkage may be retained as XPM evidence; it is not a paid or bank-reconciled label.

Only one delivery can own a practice/time UUID. Only one non-cancelled delivery can own a local entry. An uncertain entry cannot obtain a second approval or be cancelled as unsent. Explicit reconciliation reads a reviewed candidate UUID; it does not infer absence from incomplete lists and has no reset-to-queued action.

Manual reconciliation may use a newly authorised connection to the **same original practice** after a catalogue refresh or mapping change. It compares the immutable approved payload, rather than requiring the old catalogue generation forever. It records `acceptance_mode = manual-reconciliation` and acceptance-time `source_drift` if the local source changed. This resolves historical delivery evidence without approving a corrected/new export. The pre-POST rules remain strict. Selecting another practice is rejected.

Existing active or previously attempted Projects outbox records block XPM approval. A reciprocal database guard blocks new/reactivated Projects delivery while XPM owns the entry. No Projects approvals, receipts or accepted history are converted, reset or deleted. A wholly unsent, explicitly cancelled Projects item can pass the guard; attempted/accepted or uncertain records need their separate disposition and must never be silently re-exported.

The locked-entry correction flow must compose `lockedEntryTimeCorrection` into its existing **single D1 batch**: `guards` before editing the entry, and `writes` immediately after inserting the exact `locked_entry_corrections` record. This safeguard is independent of the delivery feature flag. It rejects corrections while an affected delivery is leased, in flight or unresolved. A duration change also affects later segments in the same lineage because their rounded minutes may change. Wholly unsent queued/blocked approvals are cancelled and must be reviewed again; accepted deliveries retain their immutable payload, attempt count, UUID and receipt and receive `source_drift = 1`. Each affected delivery gets an append-only event with the correction identity and reason. Correction never updates XPM or creates a replacement approval automatically.

## Live acceptance still required

Before configuring an unpaused target, verify the actual staff/time grant and practice, the two task UUID meanings, staff eligibility, job/task availability, date format, whole-minute/rounding treatment, note preservation and returned billability on an authorised disposable record. The current reader accepts the documented naive midnight date representation and rejects unproved offset/alternate formats. The 2,000-character note and one-day duration limits are initial local policy; the provider's actual limits still need evidence.

The tests use synthetic provider responses and a local D1 model. They establish default-off behaviour, contract validation, crosswalk/source fences, immutable approvals, no repost after ambiguous outcomes, receipt preservation, same-practice recovery and Projects-history protection. They do not establish live entitlement, provider idempotency, exactly-once delivery, invoiced-record editability or end-to-end production readiness.

Primary references: [Staff](https://developer.xero.com/documentation/api/practice-manager-3-1/staff), [Jobs](https://developer.xero.com/documentation/api/practice-manager-3-1/jobs), [Time](https://developer.xero.com/documentation/api/practice-manager-3-1/time), [field selection](https://developer.xero.com/documentation/api/practice-manager-3-1/field-selection), [API responses](https://developer.xero.com/documentation/api/practice-manager-3-1/overview-practice-manager), [OAuth scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/).
