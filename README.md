# Timekeeper

Timekeeper is a timekeeping application for staff timers, manual entries, priorities, recurring work, immutable reports, and explicitly reviewed time exports.

## Integration direction

Xero Practice Manager (XPM) is the sole planned practice integration. The current code implements a read-only FYI client/job catalogue and a reviewed Xero Projects export workflow. The planned transition retires those integrations through a controlled cutover while preserving local identities, historical snapshots, provider receipts, and reconciliation records.

The XPM connection and complete time-submission workflow are not yet established. Repository code and documentation do not establish deployed configuration, account connections, integration activation, or successful provider writes. See the [XPM transition plan](./docs/xpm-transition-plan.md) for the staged implementation and release gates.

An administrator setup screen now supports the isolated XPM read proof: connect, confirm the exact practice, then explicitly check bounded client/job responses. The feature remains disabled by default. The [read-proof guide](./docs/xpm-read-proof.md) explains the screen and its limits; the [isolated test-deployment guide](./docs/xpm-read-test-deployment.md) describes how to configure a separate database and protected hostname using an entry point that exposes only setup APIs and has no scheduled handler.

## Product behaviour

- Persistent staff timers and manual entries, with timezone-aware work dates and duration handling.
- Client/job work and controlled internal activities, with client-facing descriptions kept separate from private notes.
- Staff isolation and separate administrative, reporting, and billing-review permissions.
- Priorities, recurring schedules, calendar summaries, history, and exception monitoring.
- Calendar reporting periods distinct from immutable close periods; closing and ordinary reporting must not independently duplicate time exports.
- Locked entries, audited corrections, and scoped late-entry amendment windows that produce new report versions without rewriting the original report.
- PDF, CSV, and XLSX artifacts generated from the same immutable snapshot.
- Durable report-delivery and time-export outboxes, exact-payload approval, and explicit handling of ambiguous provider responses.
- Historical billing evidence that distinguishes a provider's time status from invoice authorisation or payment.

## Current software architecture

| Layer               | Implementation                                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Interface           | React, TypeScript and Vite, served through Cloudflare Worker Static Assets                                                              |
| API                 | Hono on Cloudflare Workers                                                                                                              |
| Identity            | Microsoft Entra ID through Cloudflare Access, with additional Worker-side JWT validation and role checks                                |
| Data                | Cloudflare D1, UTC timestamps and timezone-aware reporting                                                                              |
| Practice catalogue  | Read-only FYI synchronisation and validated catalogue imports                                                                           |
| Reports             | Versioned snapshots and PDF/CSV/XLSX generation                                                                                         |
| Delivery            | Resend API and a durable per-delivery outbox                                                                                            |
| Current time export | Server-side OAuth, encrypted rotating tokens, cached Projects catalogue, explicit mappings, immutable approvals and durable submissions |

Identity, authorisation, CSRF protection, entry ownership and mapping revisions are checked in the Worker. External-write approval and reconciliation remain application responsibilities throughout the planned XPM transition.

## Local development

Use Node.js **22.12.0 or later**. Install dependencies, create local configuration from the example template, migrate the local database, and start the development server:

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Use isolated development identities and test data. Configure local settings from the example template without copying production credentials or enabling real external writes. Environment-specific account setup and operational approval belong outside the public project documentation.

## Validation

The following checks do not deploy the application:

```powershell
npm run format
npm run lint
npm run typecheck
npm run test:security-audit
npm run test:xpm-test-config
npm run security:audit
npm test
npm run build
```

`npm run build` builds the client and runs a Wrangler deployment dry run. Application tests use the Cloudflare `workerd` runtime and local D1 migrations. The security audit runner has separate Node tests. See the [security evidence guide](./docs/security-evidence.md) for dependency scanning, code scanning, provenance and assessment boundaries.

## Data migrations and release gates

D1 migrations are forward-only and apply in filename order from `migrations-d1`. Migration `0010_friday_close_and_reports.sql` adds immutable close/report records, `0011_xero_projects_workflow.sql` adds the existing Projects workflow, `0012_close_amendment_windows.sql` adds audited late-entry amendment windows, and `0013_xpm_read_proof.sql` adds isolated XPM connection/proof records. Historical migration names do not prove that an integration is connected or ready for use.

Do not edit applied migrations or discard audit history. Review the target environment, pending migrations, backups, connection state, dispatch pause state and approved cutoff before any release. A code rollback does not undo database migrations or accepted external writes. Successful checks alone do not approve deployment, remote migration, report delivery or time submission.

The [XPM transition plan](./docs/xpm-transition-plan.md) defines the required access proof, catalogue crosswalk, source fencing, historical reconciliation, reviewed submission and verified billing-status gates.
