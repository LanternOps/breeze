# cloud-15408-15409-web-links: ABORTED, no pull request

Checked against `main` at `3781738233`. The premises of both parts do not hold there, so no code was changed and no work branch or PR was pushed.

## 1. Backup tab with "All organizations" (#15409): already works on main

- `DeviceDetails.tsx` wraps the whole record in `RecordOrgProvider value={device.orgId}`. The Backup tab and its children (`DeviceVaultStatus`, `ExternalBackupCard`, `BackupVerificationTab`, `SeedSeriesRow`) send through `useRecordFetch`, which adds `?orgId=<device's organization>` to every request. The URLs in the source show only `deviceId` because the hook adds the rest.
- This came with #15245 (`29cad8cc5b`, 2026-12-24). The first tags that contain it are `v0.134.0-rc.1` and `v0.134.0`; `v0.133.0` does not. A report from an earlier version would fit. That is an inference: the issue was not read, as the brief requires.
- The API routes behind these requests read `orgId` from the query (`resolveScopedOrgId(auth, c.req.query('orgId'))`).

Evidence, with the real `fetchWithAuth`, the header on "All organizations", and only `fetch` stubbed:

- Existing suite `DeviceDetails.recordOrganization.test.tsx`: 65 passed. It opens every device tab with another organization and with none selected, and fails on a request without the device's organization.
- Temporary probe (not committed), with data in every child and the actions clicked: 1 passed. All 16 distinct requests carried the device's organization:
  - reads: `jobs`, `status/:id`, `snapshots`, `seed-series`, `seed-series/:id/outstanding`, `providers/devices`, `vault`, `verifications`, `recovery-readiness`
  - actions: series pause, job cancel, vault sync, verify, legal hold, immutability, provider unlink
- Seen red: with the provider's value in `DeviceDetails.tsx` set to `undefined`, the same probe failed and listed all 16 as "asked for no organization". The change was reverted.
- "Run backup now" was not in the probe. The existing suite covers it with another organization selected, through the same hook.

## 2. "Notification preferences" link (#15408): the link is wrong, but the requested target does not fix it

- `/settings/organization` is not a page. `pages/settings/organization.astro` only answers 301 to `/organizations`, since #5737.
- Checked in Chromium against the dev server: `/settings/organization#notifications` ends at `/organizations#notifications`, the organizations board. The board has no notifications tab. The requested change would leave the defect in place, and a test on the `href` would pass anyway.
- The hash `#notifications` is right, but the page that reads it is `/settings/organizations/<organization id>#notifications` (`OrgSettingsPage`).

| Situation | What the link reaches |
|---|---|
| One organization selected | Today and with the requested target: the board. `/settings/organizations/<id>#notifications` would reach the tab. |
| "All organizations" selected | The board. There is no organization id to build a link from. |
| A user who may not open it | The board shows its "access denied" state when the list read answers 403. The settings page reads `GET /orgs/organizations/:id`, which is for partner and system scope, so an organization user would get its load error (read in the code, not run). |

Even the right tab does not hold what the label promises. It opens with the note "These settings are saved but not used yet: Breeze sends nothing with the sender, mail server, Slack, webhook and alert type settings here", and points to `/alerts/delivery`. The settings belong to the organization, not to the person who opened the menu.

The same stub is the target in two more places:
- `NotificationCenter.tsx`, notifications of type `system` without a link of their own
- `UsersPage.tsx`, `/settings/organization#security` for organization users

## Decisions for the owner

1. **#15409:** close as fixed by #15245, once confirmed on v0.134.0? If it still occurs there, the version and the failing request are needed. Recommended: yes.
2. **#15408:** where should the link go?
   - `/alerts/delivery`: what actually sends alerts; the unused-settings note already points there. Who may open it was not checked. **Recommended**, with a label that fits.
   - `/settings/organizations/<id>#notifications` when one organization is selected, hidden otherwise: closest to the brief, but leads to settings that nothing uses.
   - Remove the link until personal notification preferences exist.
3. Should the two other links to the stub be corrected in the same PR? Recommended: yes.

## Checks

| Check | Result |
|---|---|
| `DeviceDetails.recordOrganization.test.tsx` | 1 file, 65 passed |
| Temporary probe of the Backup tab | 1 passed; red without the provider |
| Redirect in Chromium | ends at `/organizations#notifications` |

Not run, because there is no code change: the other web suites, contract tests, typechecks, `pnpm pre-pr`, the reviewer subagent, the `@strix-security review` comment.

Review summary: none, there is no diff to review.

Refused calls: none.

## Not verified

- Nothing was run against a live API with real data; API behaviour was read in the code.
- The two access cases in the table were read in the code, not tried with such users.

## Release note

None.
