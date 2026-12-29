# Bulk review of the XPM catalogue

The catalogue setup screen can review an existing staged Practice Manager catalogue as a whole. It keeps the existing mapping decisions and the final preview-and-promote workflow. It does not require a new database migration or another Xero consent grant.

## Administrator workflow

1. Open the Practice Manager setup screen and resume the staged catalogue. Fetch a new catalogue only when no usable stage exists or the stage has expired.
2. Review clients first. Inspect the suggested matches and approve the ones that are correct. The bulk action applies to the displayed category across the complete staged catalogue, including records beyond the first page.
3. Open **Choose individual new clients** to approve a subset. Check the client names and references, then choose **Review selected new clients**. The selection starts empty and covers all pages. Confirm only the selected clients. The separate **Create all new clients** action covers the whole category.
4. Review jobs once their client decisions are saved. Job suggestions are restricted to the selected local client. Confirm suggested matches and new jobs in their separate groups.
5. Resolve remaining conflicts using record search and explicit mapping controls. For an initial client-only switch, the option below can leave undecided clients for a future review.
6. Generate the final catalogue-switch preview. Check the linked/created counts and the existing Timekeeper-only records that will be retained. Type the displayed confirmation only when that preview is correct.

Bulk approval saves review decisions. Local client/job creation and updates happen only when the administrator applies the final preview. Existing time entries and their client/job IDs remain intact, and the source switch does not submit time to Xero.

## Start with approved clients and no current jobs

On the live site, an administrator can leave 1–200 clients undecided when switching from the original catalogue for the first time. Use the latest saved review, with the read-only connection active, time delivery paused, no current XPM jobs, and all established links retained. At least one client must have an approved decision. A stale or changed decision needs fresh review.

Check the full list under **Leave … for later review** and tick the box only if every listed client should stay out of new entries. Preview the switch. Check the available client count, zero jobs, the names and references of the clients left out, and the unmatched local counts. Enter the confirmation shown for this preview. There is no one-click undo.

The switch keeps existing time entries, unmatched clients and previous jobs for history. Staff can select an available client directly or filter by group and leave the job blank. The clients left out receive no link or creation decision. Once the practice has updated them or created new jobs in XPM, fetch a fresh catalogue, review the new snapshot and preview it before applying changes. Refresh the group directory separately if memberships changed.

## Matching rules

Names are suggestions, not authoritative XPM identities. An existing XPM UUID crosswalk takes precedence. A unique exact normalized name can be suggested when there are no conflicting identifiers, existing assignments or competing claims. Normalization uses Unicode NFC, lowercase and collapsed whitespace; it does not remove punctuation or company suffixes to create an automatic match. Similar names, duplicate names, conflicting codes, inactive candidates and records already assigned to another identity need manual review. A client code match with a different name is also a manual-review case. The review includes inactive local records so they cannot silently be mistaken for a missing record.

Jobs are assessed under their reviewed client. A unique exact job number under that client can be suggested even when its display name changed. A name shared by jobs under different clients cannot cause a cross-client link. Jobs whose client has not yet been reviewed are shown separately until the parent decision is saved.

The analyser checks the full bounded staged and local inventories: at most 20,000 staged records and 20,000 local records, counting clients and jobs together within each inventory. It fails explicitly when its bounds are exceeded; it never interprets a truncated search or the first display page as evidence that a record is new. Similarity checks provide conservative manual-review hints, with a separate workload limit. Up to five candidate names are displayed per record, alongside the full candidate count. Local records absent from the active XPM snapshot are preserved. This workflow does not restore, archive, delete or otherwise change a client or job in XPM.

## Review consistency

Every bulk submission includes the current analysis digest, mapping-review revision, local-catalogue revision, record kind, chosen action and exact selected XPM UUIDs. The server recomputes the analysis before accepting a batch. Decisions are saved in a transaction guarded by the current connection, catalogue generation, review and local revisions. The client processes at most 200 selected records per request and shows progress for larger groups.

The selection is fixed when the administrator starts the operation. After each successful batch, the client refreshes the analysis before continuing with the remaining selected records. A changed or ambiguous result stops the operation; an uncertain network response is never automatically retried. Already saved decisions are retained and can be inspected by refreshing the review.

Bulk-created proposals also retain their analysis provenance. Changes to the local inventory or a job's selected parent require fresh review before promotion, so an intervening import or parent remapping cannot silently introduce duplicate records. The existing atomic promotion, one-to-one crosswalks, source isolation and historical time protections remain in force.

## Deployment

This update needs no additional migration, reconnection, consent reset or replacement of a valid staged catalogue. Regenerate any unapplied preview issued by an older version. Keep the existing deployment profile, selected practice and independent time-delivery controls. The initial client-only exception is limited to the live read-only configuration and covered by local database tests with synthetic clients.

For the underlying staging, identity and promotion contract, see [the catalogue runtime guide](xpm-catalogue-runtime.md).
