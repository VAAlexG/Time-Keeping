# Weekly SharePoint filing proposal

This plan is for a future production release. It enables no uploads, grants or schedules. Keep private test and [pilot mode](xpm-client-groups.md#private-test-pilot) outside the filing process, even when staff use real clients.

## What goes where

| Destination                         | Weekly files                                                                                    | Rules                                                                                                                                                                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Restricted practice archive         | Existing close PDF and workbook, individual staff timesheets, group totals broken down by staff | Only authorised practice managers may read the archive. The close files can contain internal notes, staff emails and multiple clients.                                                                                                            |
| Individually approved client folder | One PDF covering that client's completed billable work across all staff                         | Include only the client label, period, work dates, approved client descriptions, durations and total. Omit staff identities, rates, internal notes, other clients, group names and subtotals. Hold missing or unreviewed descriptions for review. |

Generate each client PDF from an explicit list of permitted fields filtered by practice, stable client ID, client work type and billable status. Never copy a practice report into a client folder. Keep filing independent of email, Xero submissions and client sharing.

## Use the closed week

- After a successful [Friday close](../server/friday-close.ts), verify the saved [report version](../server/close-report.ts), snapshot and file checksums. Use the recorded coverage from the previous Friday at 8 pm Brisbane time up to, but excluding, the current Friday at 8 pm. The live client PDF uses whole dates and can include different entries.
- Initially admit only scheduled production closes after activation. Skip suppressed delivery, previews, drafts, backfills and periods under amendment. Recheck eligibility before upload.
- Derive staff timesheets by employee ID. For group reports, save the approved practice's membership and client links alongside the close. Today's [group report](xpm-client-groups.md#time-reporting) uses the latest directory. Freeze the membership for corrections and retries. Count a shared client once in the combined total and once per relevant group. Hold incomplete group reports for review.

## Confirm destinations

1. Have the practice owner confirm the authoritative client library, a separate restricted practice archive, permitted readers and retention policy. Verify inherited access and external sharing. Templates and folder names alone cannot identify a destination.
2. An administrator maps each practice and client ID to the exact tenant, site, library and [folder ID](https://learn.microsoft.com/en-us/graph/onedrive-addressing-driveitems). Save the approved parent, mapping revision and approver. Reject shared destinations, group folders and overlaps with the practice archive. Never guess by name or create folders automatically.
3. Use a dedicated production identity with [Microsoft Graph selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview). Verify consent, explicit resource grants and denial outside approved locations. Before every write, recheck identity, folder ancestry, access and mapping revision. Pause on changes or uncertainty.

## Prevent duplicate or stale filings

Keep a separate filing queue with one unique record per practice, report version, document kind, subject ID and format. Store the approved destination revision, exact bytes and checksum. Use a stable filename including cutoff, subject reference and version. Claim each record atomically and [fail on filename conflicts](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession?view=graph-rest-1.0). After a timeout or conflict, verify destination and content before retrying. Flag mismatches for review. Record the remote item ID and result without logging file contents, names or credentials.

For a [correction](../server/close-amendments.ts), cancel pending obsolete files and link new versions to prior filings. Preserve earlier copies. Require review if a client lost all billable time, needs a withdrawal or changed folders. Never silently redirect a queued file.

## Rollout

Start with an administrator preview showing proposed files, totals, destinations and exceptions. Test with synthetic data in isolated folders, including two staff, overlapping groups, moved folders, revoked access, duplicate runs, interrupted writes and amendments. Inspect client PDFs for leakage. Verify pilot data produces zero filings. After sign-off, enable the restricted archive first and add approved client folders gradually. A pause switch must stop new writes without disrupting weekly close.
