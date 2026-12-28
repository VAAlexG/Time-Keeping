# XPM client groups

Open **Client groups** or `/?setup=xpm-groups` with an administrator or reporting account. An administrator starts the first **Sync groups from Xero**. Later visits by an administrator refresh a snapshot at least 24 hours old. **Refresh** rereads Timekeeper. **Sync groups from Xero** requests the current directory from Xero, for example after archiving clients. No cron or catalogue approval is involved.

The default view includes every group, including empty ones, and members found on Xero’s active client list. Group details can also include people or businesses outside that list. Include those members to inspect all memberships or report their historical time. Absence from the active list does not confirm why a client is missing.

Search a client or group name, choose a group, or browse the members in the directory. Searching finds whole groups so that subtotals do not silently lose members. The CSV contains the visible groups, including empty groups, each membership and link status. Treat this export as client data.

## Link existing clients for reports

On the live site, the administrator can **Fetch clients and jobs for review** in Practice Manager and open **Link clients for reports**. Preview the eligible pairs in the latest staged review. Exclude any uncertain pair before confirming. Only unique exact active matches without competing claims, conflicting identities, previous decisions or conflicting codes qualify. The client and job catalogue stays on its current source.

Confirmation writes durable practice and client links and matching review decisions. It does not add clients, link jobs, send time or edit Xero records. Completed batches of up to 200 clients remain linked if a later request stops. Reopen the same review to check its current state before continuing. Refresh reports to see the linked hours, including relevant historical entries. The group filter in regular time entry still requires a separately promoted catalogue.

## Time reporting

**Time report** accepts 1–366 inclusive Brisbane dates and starts at month to date. It applies the latest synced membership to the chosen period. It cannot reconstruct former memberships or show time from a client that has since left all selected groups.

Only established client UUID links in the selected practice count. A dash means unlinked or unavailable. A linked client with no completed entries shows zero. Historical entries of inactive linked clients still count while the client remains a group member. The report clips completed client work at the date boundaries, excludes running timers and draft amendments, and splits billable and non-billable time. It does not import time or submit entries.

For linked clients, choose **Time report**, the reporting period and **Update report**. Filter by **Report client** or **Staff member** to inspect one contribution. The staff breakdown counts each linked client once. Unattributed historical time remains in the total. **Download staff CSV** exports one row per contributing staff member and client. The report contains no individual notes. Only authorised report viewers and administrators have access.

A shared client appears in each group subtotal. The combined total counts its time once. The CSV includes its numeric values on the first visible membership and identifies that group on the other rows.

The time-entry group filter appears with a promoted XPM catalogue and active linked members. Staff only receive groups with selectable clients and their local IDs. Search narrows the selection before display limits. A group is a filter. Entries still refer to actual clients and jobs. Changing the filter preserves the current draft selection.

## Private test pilot

Open `/?setup=xpm-pilot` on the private test site using your own work account. Administrators can also choose **Pilot mode**. An invited employee opens directly in the pilot.

1. Choose a group or search the saved directory. Select up to ten active clients. You can select members of different groups.
2. Choose a selected client and enter a Brisbane start date, time and duration in minutes, or start the pilot timer. Choose billable or non-billable time. Use test notes only.
3. Both staff can select the same client independently. Choose **Refresh pilot** to pick up changes from the other person. **Pilot group report** shows completed hours by staff member and the combined hours. Filter by Brisbane dates, group, client or staff member. A client in multiple groups counts once in the combined total. **Download staff CSV** lists one row per staff member and client with the matching group names. Keep the file private.
4. **My entries** shows your own time across dates, including clients that have left their groups. Edit manual entries, or change a stopped timer's note or billable status while preserving its exact duration. Resetting clears only your own pilot entries, timer and selections after confirmation.

Each person has up to 250 entries. Manual durations can be 1–1,440 minutes. Your own entries cannot overlap. Two staff can record the same time against the same client. A timer keeps running across reloads until stopped or removed. A client with pilot entries must have those entries removed before deselection. If a save is interrupted, refresh to check its result before acting again.

The pilot reads the saved group snapshot. Opening, recording and reporting in the pilot require no Xero requests. They cannot stage links, submit time, close a period, bill, send emails or promote pilot entries. The normal reports and timesheets remain separate. The pilot intentionally bypasses job selection. Validate real classifications and delivery separately before a production rollout.

### Preview a combined report

An administrator can choose **Show sample hours** in **Pilot group report**, or open `/?setup=xpm-pilot&pilotSample=hours`. The preview is available for a two-person team while the other person has no selected clients in the saved directory. It grants no sign-in access.

With an empty pilot, the report uses two active clients from one group where possible. It shows 1h 30m for you and 2h for your colleague, including 45m of combined non-billable time. Select your own clients to preview them instead. Once you have an entry, your row uses your saved totals for the period. The other row uses example hours dated to the Brisbane day when the pilot opened. Filtering the dates can exclude those hours.

The preview runs in the browser. It never adds entries or selections. CSV downloads are unavailable during preview. Choose **Hide sample hours** to see saved totals and export them.

### Access and privacy

Use a private Worker variable `XPM_PILOT_TEAM` containing two distinct email addresses and display names. For example, `[{"email":"owner@example.test","name":"Owner"},{"email":"member@example.test","name":"Colleague"}]`. Keep the real roster outside the repository. Keep the existing administrator list unchanged. Grant the two accounts access only to the private test hostname. Verify the employee can only use the session and pilot endpoints before admitting them at Cloudflare Access. Remove the employee's Access permission before rolling back to a version without this restriction.

Only the configured pair share selected group clients, completed entry counts and billable and non-billable durations for the requested dates. This includes existing pilot data for the current connection. Check existing entries before enabling or changing the pair. Each participant alone sees their own individual entries, notes, timestamps and timer. An unlisted administrator retains an isolated personal pilot. An absent or invalid roster disables sharing and the private app denies employee access.

The pilot API requires the private test origin and matching runtime callback, a connected practice, an existing directory, and enabled runtime and catalogue flags. Time delivery, Projects, consent reset and the read proof must all be off. The read-proof Worker denies the route. Writes require CSRF and current connection, directory and personal pilot revisions. Migration `0018_xpm_group_pilots.sql` adds one isolated pilot document per user and removes all pilot data when the grant is retired. A normal token refresh preserves it. The [weekly SharePoint filing proposal](sharepoint-weekly-filing.md) excludes pilot data.

## Operations

- Apply `0017_xpm_client_groups.sql` to the intended D1 database before deploying. It adds one bounded snapshot and a trigger that retires the directory on grant change, disconnect or required reconnect. Token refresh keeps the snapshot. Roll back by returning to the previous Worker version and retaining the additive migration.
- The runtime requires `XPM_ENABLED` and `XPM_CATALOGUE_ENABLED`. The read-proof Worker cannot access the routes. The [XPM group API](https://developer.xero.com/documentation/api/practice-manager-3-1/client-groups/) uses the existing runtime client read grant.
- The administrator POST requires the current session CSRF token and connection and directory revisions. Timekeeper checks the selected practice, then reads the list and every detail with up to three simultaneous reads. The five-minute lease expires after an interrupted request. A complete snapshot replaces the previous one atomically only under the original connection, lease and revision.
- When at least one member is present, sync independently reads the complete XPM active client list through the existing bounded client reader. Up to 50 pages of 200 clients are supported. Only each member’s presence on this list is retained. No job request, catalogue staging or change to client links occurs. A failed page invalidates the whole sync.
- The directory stores group and member names, UUIDs and active list status with sync metadata. Group read limits are 40 groups, 10,000 memberships, 2 MiB per response, 8 MiB in total and 1.5 MiB stored. Over-limit, malformed, partial or failed reads leave the previous snapshot intact while the grant remains valid. Respect the provider retry time, then refresh before starting another sync.
- Verify the intended profile, binding, Access challenge, checks and dry run before release. Compare counts per group with Partner Hub, including empty groups. Check an unlinked member and a linked member with known completed time where available. Confirm the selected practice, catalogue generation, saved review, links and deliveries are unchanged. Never put directory data or credentials in logs or fixtures.
