# Handoff: device record, organization and maintenance

- **PR:** #15245, https://github.com/LanternOps/breeze/pull/15245 (branch `fix/device-record-organization-and-maintenance`)
- **State:** open, not merged, no issue closed.
- **Release note:** A device's page now always works in the device's own organization, whichever organization is selected in the header, and shows when a device is in maintenance, until when and why. Its texts and error messages appear in the operator's language, and failed reads offer Retry.

## Points

| # | Result | Note |
|---|---|---|
| 1 | done | All reads and actions of the Backup tab. The tab has no links to `/backup`, so there was none to change. |
| 2 | done | |
| 3 | done | |
| 4 | done | With "All organizations" the tabs say that detection is off for the customer. |
| 5 | done | Failed read says so with Retry. |
| 6 | done | In `components/software/**` only the reader of the address changed. |
| A test | done | `DeviceDetails.recordOrganization.test.tsx`: 32 tabs × 2 headers, plus the backup action. |
| 7 | done | The device's own read already returned the end and the reason; no API change was needed. |
| 8 | done, with a limit | See decisions 1 and 2. |
| 9 | done | One helper, `lib/apiErrorMessage.ts`, also used by `runAction`. |
| 10 | done | An unfinished condition is named. |
| 11 | done | Names of the fields in the dialog, numbers from the move's answer (`lost`). |
| 12 | done | External backup Retry and the OneDrive 403 were no longer true: #15230 fixed them on `main` during this work. |
| 13 | done | |
| 14 | done in the dialog; buttons left | Create, Edit and Delete stand in `DeviceGroupsPage.tsx`, which is not to be touched. |
| 15 | done; Hardware not reproduced | Patches was 250 px and the deploy keys 368 px over with our fixture data, now 0. Hardware was 0 px before and after; long adapter names and addresses now wrap as the likely cause. |
| 16 | done, one text left | "Group assignment: None" stands in `DeviceGroupsPage.tsx`: left. |
| 17 | done | The record uses the `/audit` names; about 80 names were added in 8 languages. A test fails when the server labels an activity that has no name. |
| 18 | done | |
| 19 | done | See "Left" for wording outside the record. |

## Left, and why

- `DeviceGroupsPage.tsx`: the buttons of point 14, "Group assignment: None" (file of another change).
- One private note for the orchestrator: look at `apps/web/src/components/filters/DeviceTargetSelector.tsx`.
- `POST /patches/held-versions` keeps the header's organization: it is a partner-wide list.
- Bulk toasts of the device list ("put into maintenance mode") and "device(s)" in `scripts.json`, `policies.json` and `billing.json`: not the record.
- Names of rare agent commands in Activities stay English after a translated "Queued command:", as on `/audit`.
- `RemoveDeviceDialog` still gets the stored status.

## Requests of the record that were checked

The device's organization goes with each of these (seen in the test, both headers):

`GET` /ai/operator/tasks, /backup/jobs, /backup/providers/devices, /backup/recovery-readiness, /backup/seed-series, /backup/snapshots, /backup/status/:id, /backup/vault, /backup/verifications, /changes, /config, /config/ml-feature-flags, /config/preview-features, /configuration-policies/effective/:id, /custom-fields, /devices/:id/alerts, /discovery/assets, /peripherals/activity, /peripherals/devices/:id/effective, /playbooks/executions, /policies/compliance/device/:id, /reliability/:id, /security/encryption/devices/:id/recovery-keys, /security/status/:id, /tickets, /topology/sites/:id/nodes, /topology/sites/:id/settings, /vulnerabilities/devices/:id/software; `POST /backup/jobs/run/:id`.

Traced in the code (requests after a click or with rows): backup cancel, legal hold, immutability and verification; patch scan; security scan, scan cancel, threats, recovery key reveal/rotate/collect; reliability offenders; monitor reset; link groups; script details, runs and cancel; alert actions; process list; vulnerability actions and tickets; circuits and interface roles; remote sessions and tunnels; EDR actions; endpoint chat; incidents; assignments for the move dialog; `/software#deploy=…&org=…`.

No organization needed: everything under `/devices/:id/…`, `/onedrive/devices/:id/state` (the device names itself), `/partner/me/entitlements`, `/users/me`, `/auth/*`, `/extensions`, `/orgs/organizations`, the assistant's own sessions.

## Checks

| Check | Result |
|---|---|
| Web: `src/components/{devices,backup,aiOperator,peripherals,filters}`, `EncryptionPage`, `src/hooks`, `src/services`, `src/locales`, `src/lib` (with `__tests__` and `i18n`) | 824 files, 13817 passed, 1 todo |
| API suites of the changed routes: `moveOrg`, `assignParkedDevice`, `deviceOrgMove`, `orgs*` | 7 files, 762 passed |
| API contract tests: `npx vitest run contract` | 286 files, 9491 passed, 3 skipped |
| Integration: `deviceMoveOrgConfigPolicyAssignment` against a real database (before the last merge of `main`) | 4 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 57 passed, 2 failed (below) |

The two failures of `pnpm pre-pr`: `ci-area-gating` asked for a rule for a new cross-area test; the rule is added and the suite passes in the `node --test` run above. The **API typecheck ran out of memory and did not finish**: it is left to CI. Web typecheck and both eslint runs passed.

## Seen red first

- Part A: 46 tests of the record's organization.
- Part B: 6 of 11 maintenance tests.
- 9/10: 9 tests. 11: 5 web, 1 API, 1 integration (the count was 0 instead of 2). 12: 12 of 16. 13: 4. 14: 2 web, 2 API. 18: both new tests.
- 15: page overflow measured in a browser at 390 px (numbers above).
- 16/17: 8 of 9 German rendering tests; OneDrive 1.
- 19: 17 wording tests, the action table texts, and the terminal line. The tools page test (no placeholder as a name) too.
- After review: 6 (preview with site, failed site read, unfinished condition ×3, 17 activities without a name).

## Review

One in-session reviewer subagent read `git diff origin/main...HEAD`. 7 findings:

1. Duplicate import in `SoftwareCatalog.test.tsx` after merging `main`: fixed.
2. Remote Tools opens in the first minute of maintenance although some of its requests are refused until the next heartbeat: kept, because the brief asks for it (decision 1).
3. 17 activities had no `/audit` name: fixed, with a test.
4. Group preview ignored the chosen site: fixed.
5. An unfinished condition showed "Add filter conditions": fixed.
6. Vulnerabilities tab kept the old organization after a move elsewhere: fixed.
7. A failed read of the sites hid the site field: fixed (said, with Retry). A form sent before the sites have loaded is still refused by the server.

## Refused calls

None. Both PR comments (review summary, `@strix-security review`) were posted.

## Not verified

- Nothing ran against a live stack with a real agent.
- Hardware overflow of 48 px (not reproduced).
- Translations were not read by native speakers.
- Whole web and API unit suites: left to CI. API typecheck: ran out of memory, did not finish, left to CI.
- CI was not watched.

## Decisions for the owner

1. **Remote Tools during maintenance.** It is enabled as asked, but until the next heartbeat the server still answers "Device is maintenance, cannot execute command" to its reads, and refuses a terminal or file session. Either accept a recently seen maintenance device on the server, or disable the button for that minute.
2. **Connect Desktop** stays disabled while the stored status is `maintenance`, because the server starts no live session then.
3. `GET /orgs/sites` got the additive field `limitedToSites`, because `/users/me` is read by `stores/auth.ts`, which was not to be touched.
4. The record's activity names changed also in English, to those of `/audit` ("Turned on maintenance mode" instead of "Maintenance mode enabled").
5. `.github/scripts/classify-pr-paths.sh` got one rule: a change of `deviceEventFeed.ts` also runs the web suite, because a web test reads its labels.
