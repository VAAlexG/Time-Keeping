# Bulk review of the XPM catalogue

The catalogue setup screen can review an existing staged Practice Manager catalogue as a whole. It keeps the existing mapping decisions and the final preview-and-promote workflow. It does not require a new database migration or another Xero consent grant.

## Administrator workflow

1. Open the Practice Manager setup screen and resume the staged catalogue. Fetch a new catalogue only when no usable stage exists or the stage has expired.
2. Review clients first. Inspect the suggested matches and approve the ones that are correct. The bulk action applies to the displayed category across the complete staged catalogue, including records beyond the first page.
3. Review the new-client category and confirm creation for genuinely new records. Ambiguous records stay in the manual-review category.
4. Review jobs once their client decisions are saved. Job suggestions are restricted to the selected local client. Confirm suggested matches and new jobs in their separate groups.
5. Resolve the remaining conflicts using the existing record search and explicit mapping controls. Previously saved decisions and established XPM identities remain visible.
6. Generate the final catalogue-switch preview. Check the linked/created counts and the existing Timekeeper-only records that will be retained. Type the displayed confirmation only when that preview is correct.

Bulk approval saves review decisions. Local client/job creation and updates happen only when the administrator applies the final preview. Existing time entries and their client/job IDs remain intact, and the source switch does not submit time to Xero.

## Matching rules

Names are suggestions, not authoritative XPM identities. An existing XPM UUID crosswalk takes precedence. A unique exact normalized name can be suggested when there are no conflicting identifiers, existing assignments or competing claims. Normalization uses Unicode NFC, lowercase and collapsed whitespace; it does not remove punctuation or company suffixes to create an automatic match. Similar names, duplicate names, conflicting codes, inactive candidates and records already assigned to another identity need manual review. A client code match with a different name is also a manual-review case. The review includes inactive local records so they cannot silently be mistaken for a missing record.

Jobs are assessed under their reviewed client. A unique exact job number under that client can be suggested even when its display name changed. A name shared by jobs under different clients cannot cause a cross-client link. Jobs whose client has not yet been reviewed are shown separately until the parent decision is saved.

The analyser checks the full bounded staged and local inventories: at most 20,000 staged records and 20,000 local records, counting clients and jobs together within each inventory. It fails explicitly when its bounds are exceeded; it never interprets a truncated search or the first display page as evidence that a record is new. Similarity checks provide conservative manual-review hints, with a separate workload limit. Up to five candidate names are displayed per record, alongside the full candidate count. Local records absent from the active XPM snapshot are preserved. This workflow does not restore, archive, delete or otherwise change a client or job in XPM.

## Review consistency

Every bulk submission includes the current analysis digest, mapping-review revision, local-catalogue revision, record kind, chosen action and exact selected XPM UUIDs. The server recomputes the analysis before accepting a batch. Decisions are saved in a transaction guarded by the current connection, catalogue generation, review and local revisions. The client processes at most 200 selected records per request and shows progress for larger groups.

The selection is fixed when the administrator starts the operation. After each successful batch, the client refreshes the analysis before continuing with the remaining selected records. A changed or ambiguous result stops the operation; an uncertain network response is never automatically retried. Already saved decisions are retained and can be inspected by refreshing the review.

Bulk-created proposals also retain their analysis provenance. Changes to the local inventory or a job's selected parent require fresh review before promotion, so an intervening import or parent remapping cannot silently introduce duplicate records. The existing atomic promotion, one-to-one crosswalks, source isolation and historical time protections remain in force.

## Deployment

This is an application code update on top of the deployed catalogue-coverage fix `78edb0b`. It needs no D1 migration, reconnection, consent reset or replacement of the staged catalogue. Keep the existing deployment profile, selected practice and independent time-delivery controls. Verify the new review screen on the isolated test Worker before promoting a catalogue or planning a production rollout.

For the underlying staging, identity and promotion contract, see [the catalogue runtime guide](xpm-catalogue-runtime.md).
