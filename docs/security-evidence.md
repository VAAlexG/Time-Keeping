# Security evidence for the Practice Manager transition

The Practice Manager transition starts with reproducible security evidence and confirmed API entitlement. Repository checks describe the exact code and dependency tree tested. They do not establish that the same revision is deployed, that provider MFA policies are correct, or that Xero has accepted an assessment.

## Dependency scans

Use Node.js 22.12.0 or later and the committed lockfile:

```bash
npm ci
npm run test:security-audit
npm run security:audit
```

To preserve distinct before/after runs, specify a new output directory:

```bash
npm run security:audit -- .codex-tmp/security-audit-after
```

The runner audits the full dependency lockfile and the production dependency lockfile separately. It does not install packages, run automatic fixes, or suppress advisories. It saves each command's raw JSON and stderr alongside a manifest recording UTC start/finish times, Node/npm versions, Git commit, working-tree dirty status, lockfile SHA-256, process exit details, and severity counts.

The counts are npm's affected dependency entries. Parent packages can inherit a finding from a child; the total is not a count of independently exploitable application vulnerabilities. The production scan is a dependency classification, not a proof that every listed package is present in the deployed bundle or reachable from an HTTP request.

High or critical findings fail the audit policy. Low and moderate findings remain visible and require triage even when they do not block this threshold. Invalid or truncated output, process/registry failures, inconsistent counts, missing provenance, or a lockfile changed during scanning make the run incomplete and fail the command. A failed or unavailable scanner must never be described as a clean scan.

The npm audit response does not expose an advisory-database snapshot version or timestamp. The manifest records that limitation explicitly; the scan time is not a database timestamp. A dirty-tree run also needs its tested diff or a later clean-commit run to establish the complete application revision.

## Automated source analysis

The `Security evidence` workflow runs on pull requests, relevant branch pushes, a weekly schedule, and manual dispatch. It preserves the dependency evidence and runs CodeQL v4 against JavaScript/TypeScript with the `security-extended` query suite. The interpreted-language analysis uses `build-mode: none`.

CodeQL uploads analysis to GitHub code scanning and preserves its SARIF output as a separate artifact. A successful workflow means the analysis ran; inspect its findings before reporting a zero-finding result. Record the workflow URL, head SHA, actual tool version, query configuration, findings, dispositions, and any remediation/retest links. If analysis or artifact generation fails, retain that failure in the evidence register.

Artifacts are retained for 90 days. Preserve an approved dated evidence copy separately when the assessment requires longer retention. The scheduled workflow runs from the default branch after the change is merged; a draft branch workflow is not an established ongoing production control.

## Secret scanning

The security workflow also runs the pinned Gitleaks CLI against complete available Git history and an isolated snapshot of tracked working-tree files. Run `node --test scripts/secret-scan.test.mjs` and `node scripts/secret-scan.mjs` locally on Linux x64. Findings, incomplete coverage, and scanner failures fail the job. Its public artifact contains only the coverage/status summary; redacted location metadata remains excluded from public uploads.

See [Repeatable secret scanning](./security-secret-scanning.md) for release/checksum verification, coverage limits, private triage, and evidence retention. Preserve a run for the exact assessed revision. A zero-finding scan is evidence within its recorded scope, not a guarantee that credentials have never been exposed.

## Dependency remediation decisions

The December 2026 maintenance update raises Hono and Zod to patched releases, refreshes the affected development dependencies, and replaces the deprecated `@cloudflare/vitest-pool-workers` with `@cloudflare/vitest-plugin`. The repository already used `cloudflareTest`, so the migration updates its package/import/type name while retaining the existing D1 test setup. Vitest remains on major 4 and Wrangler on major 4.

ExcelJS remains at 4.4.0. Scoped overrides replace its affected `unzipper` dependency with 0.12.5 and `glob` beneath `archiver-utils` with 14.0.9. These overrides cross the old transitive version ranges. Keep the report workbook round-trip tests, Worker build verification, and a focused utility compatibility check as evidence for this decision. Revisit the overrides when ExcelJS publishes suitable upstream dependency updates; do not remove them without checking the resulting tree.

The application uses document workbooks and writes XLSX buffers. Its observed request paths do not call the affected unzipper extraction-to-directory operations. That limits the observed exposure but does not justify suppressing installed dependency findings. Avoid audit suggestions that downgrade ExcelJS to 1.7.0 or restore the obsolete Vitest 3 Cloudflare pool.

## Authentication regression

The Worker requires an `exp` claim when verifying Cloudflare Access tokens. The signed-token regression suite checks missing/expired expiry, issuer, audience, token type, and rejection of the local identity shortcut on a deployed hostname. Its keys and JWKS responses are test fixtures.

This hardening does not demonstrate a forged Cloudflare token or prove a production token lacked expiry. Provider policies, session duration, MFA enforcement, and the deployed issuer/audience configuration require separate runtime evidence.

## Remaining assessment evidence

Before describing the application as assessed, establish:

- The exact deployed revision, environment, routes, database bindings, and whether the test results apply to it.
- Authenticated application tests across employee, reviewer, administrator, and unauthenticated roles, including cross-user access, CSRF, OAuth replay/state binding, export access, and error/log handling.
- A dated secret-scanning run for the assessed revision, with privately recorded dispositions for any findings.
- Cloudflare Access and Microsoft Entra MFA policies, administrator access, token/secret storage, transport protection, retention, recovery, and incident-response evidence.
- A findings register with impact, affected revisions, fixes or accepted dispositions, and retest evidence.
- Xero's actual assessment scope, required evidence format, acceptance criteria, and whether an independent assessment is required.

Use a designated test environment and synthetic records for authenticated testing. Keep assessment correspondence, private account identifiers, policy screenshots, credentials, and customer records out of this public repository. Share them only through the approved assessment channel.

## References

- [npm audit documentation](https://docs.npmjs.com/cli/audit.html/)
- [Cloudflare migration to the Vitest plugin](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/)
- [GitHub code scanning workflow options](https://docs.github.com/en/code-security/reference/code-scanning/workflow-configuration-options)
- [Xero security standard for API consumers](https://developer.xero.com/partner/security-standard-for-xero-api-consumers/)
- [Practice Manager transition plan](./xpm-transition-plan.md)
