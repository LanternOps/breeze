# Handoff: cloud backup keeps the page, connections and configurations can be managed

- Pull request: #15130, https://github.com/LanternOps/breeze/pull/15130
- Branch: `fix/c2c-manage-and-backup-leftovers`, base `main`
- Premise: held. `configs.ts` has POST, PATCH and DELETE; `connections.ts` has the test route and DELETE.
- API: not changed. F9 needed no new field: the page joins the names from the two lists it already reads.

## Each point

| Point | State | What was done |
|---|---|---|
| `/c2c` F1 | done | Page, box and focus stay; the search waits for a pause; only the table is busy; an older answer never lands last; the item filters read only the items. |
| F2 | done | Error with Retry in its own tab, gone after the next good read. Earlier rows stay below it and are named as older when they belong to another search or page. |
| F6 | done | Items are paged by the server. Jobs say that only the newest 100 are listed (the route has no paging). The dialog shows "x of N". |
| F7 | done | The filter and a line below it ask for the whole address. |
| F5, connections | done | Test and Remove. |
| F5, configurations | done | Create, edit, delete, with the fields of `schemas.ts`. |
| F8 | done | The reason stands below the table and is tied to each Sync button. |
| F9 | done | Configuration, connection and the reason of a failure in each job row. |
| F10 | done | A failed check says so, with Retry, on the first step and on the manual step. |
| F3 | done | First line says that restore is not available; no Restore button, no "ready" badge. |
| F13 | done | Reset clears and reads again; a failure is shown. The new reads of group 1 already did this, so its test was green from the start. |
| F4 | left, as asked | See "Decisions for the owner". |
| `/backup` F16 | done | Device link and snapshot time in the status; a snapshot that is not in the list is named as such; every choice names a device. |
| `/backup` F31 | done | Discover with a choice of the device in the header, also with known instances. |

All findings still held on fresh `origin/main` when the work began.

## What the code does when a question is confirmed

| Question | Handler | What happens |
|---|---|---|
| Remove the connection "…"? | `apps/api/src/routes/c2c/connections.ts:117-145` | Sets `status = 'revoked'` and `updatedAt`. The row stays. The provider is not called. No configuration is changed or deleted. |
| Delete the configuration "…"? | `apps/api/src/routes/c2c/configs.ts:114-138`, refusal at `:27-28` | Deletes the row. With jobs or items the server answers 409 and deletes nothing; its message is shown. |

Test has no question, because it changes nothing a person sees: `connections.ts:150-228`. For a platform app connection with a tenant it checks or renews the access token. For any other it looks only at the stored status.

## Requests

| Button | Request | Body |
|---|---|---|
| Test | `POST /c2c/connections/:id/test` | none |
| Remove | `DELETE /c2c/connections/:id` | none |
| Save (new connection) | `POST /c2c/connections` | unchanged: `provider, displayName, tenantId?, clientId, clientSecret, scopes, authMethod` |
| Create (configuration) | `POST /c2c/configs` | `connectionId, name, backupScope`, and if filled in `targetUsers, storageConfigId, schedule, retention` |
| Save (configuration) | `PATCH /c2c/configs/:id` | only the changed ones of `name, backupScope, targetUsers, storageConfigId, schedule, retention, isActive` |
| Delete | `DELETE /c2c/configs/:id` | none |
| Retry (platform app check) | `GET /c2c/m365/config` | none |
| Discover, Discover instances, Run discovery | `POST /backup/mssql/discover/:deviceId` | none |
| Backup Now (SQL Server) | `POST /backup/mssql/backup` | unchanged |

Every request carries the organization that the page showed when it was drawn.

## What a person sees differently

- Typing in the item search no longer replaces the page with a spinner.
- A tab whose read failed shows the error and Retry, and no "nothing here" text.
- Connections: Test, Remove and a labelled Sync with the reason below the table. The result of a test stands under its row.
- Configurations: New configuration, Edit, Delete.
- Jobs: names instead of only an id, and the reason of a failure.
- "Restore Selected" is now "Browse items", and the dialog is "Browse cloud items".
- Add Connection, Test, Remove and the configuration actions show for people with the permission to change organizations.
- Bare metal: "Last recovery" with a linked device and the time of its snapshot.
- SQL Server: a device choice and "Discover instances" in the header; the page stays while it is read again.

## Release note

**Cloud backup (preview):** Searching backed-up items keeps the page in place. Connections can be tested and removed, and backup configurations can be created, edited and deleted. Jobs name their configuration and say why they failed. The page says plainly that sync and restore are not available yet.

**Backup:** The bare metal panel names the device and the snapshot of the last recovery. The SQL Server tab can discover instances on any protected device, also when one instance is already known.

## Review

Review run: in-session reviewer subagent. It reported 12 findings.

- Fixed, 10, with tests seen red first: no time limit on the new reads; an unknown discovery result that could vanish; a busy question that Escape could close; a test result lost on a tab change; Add Connection now follows the same permission as the other actions; the wizard without an unknown outcome; a page range that did not match the rows after a failed read; wrong "not in the list" texts in the form; a row Discover that did nothing while another ran; unreadable users counted as 0.
- Partly, 1: the "Confirm" panel of the browse dialog is now "Selected items", without a check mark and without a test of its own. The choice of a target stays; see below.
- Left, 1: the item type mismatch (F4), as the brief asks.

The fixes were not reviewed a second time.

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/c2c src/components/backup src/lib/__tests__ src/lib/i18n src/locales` (two shards) | 2992 passed, 1 todo |
| All API contract tests (`vitest run contract`) | 284 files, 9467 passed, 3 skipped |
| `eslint` on the changed web files | clean |
| `astro check` for `apps/web` (run by `pnpm pre-pr`) | passed |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped |

After `pre-pr` one commit of `main` was merged; it changes three files of the role settings and none of this pull request. The contract tests ran before the review fixes, which change only `apps/web`. The new tests were seen red before the code, except those of the form's draft (each of six mutations was caught) and the one for Reset (the first group had already fixed it).

## Seen red

- Group 1: 15 of 15 tests of the page's reads and 4 of the dialog, for the missing behaviour.
- Group 2: 27 tests, for missing buttons, the missing error of the platform check, and job rows without names.
- `c2cConfigDraft.test.ts` was written after its code. Six mutations of the code were each caught.
- Group 3: 2 tests. The Reset test was green at once (F13).
- Group 4: 12 tests, for the missing status block and the missing device choice.
- Review fixes: 13 tests.

## Refused calls

None. The pull request and its two comments went through at the first try.

One difference from the brief: the environment adds its footer to every comment, so the body of the `@strix-security review` comment is that line plus the footer. If the review did not start, post the line once more by hand.

This branch has two commits instead of one: the second adds this paragraph, because a force-push was not used.

## Not verified

- Nothing was looked at in a browser or against a running API. All answers in tests are mocked.
- No real Microsoft 365 or Google tenant and no real SQL Server.
- The whole web suite, the whole API unit suite and the integration suites were left to CI.
- The translations are machine-drafted and were not read by native speakers.

## Decisions for the owner

1. **F4, which item type is stored.** No code outside tests writes `c2c_backup_items`. `item_type` is a free `varchar(30)` (`apps/api/src/db/schema/c2c.ts:156`). The Items tab asks for `calendar` and `chat` (`C2CItemsTab.tsx:37,39`), the dialog for `calendar_event` and `chat_message` (`C2CRestoreDialog.tsx:119,121`), and the API compares the exact word (`routes/c2c/items.ts:41`). One of the two will find nothing once items exist. Which words are right depends on the sync that is still to be written.
2. **A removed connection stays in the list** as revoked, because the route keeps the row. It has no Test and no Remove. Should it be hidden?
3. **Its configurations stay active.** The question says so. Should the route pause them?
4. **A schedule cannot be taken away** once it is stored: the update schema does not accept null. The form then offers no "Not set".
5. **Time and day are required in the form** for a daily or weekly schedule, although the schema leaves them open. Without a time the worker finds such a configuration due at each check.
6. **The choice of a restore target stays in the browse dialog**, although nothing can be started. Remove it until restore exists?
7. **The answer of a successful platform app test** says that the "Graph API is accessible", but the handler only gets a token. The page adds what was really checked. The server's text could be corrected.
8. **The jobs route has no total and no paging.** The page can only say that it shows the newest 100.
9. **"Run a sync"** still stands in the empty text of the items, and the public docs page for cloud backup names buttons ("Run Now", "Add Backup Config") that do not exist. Neither was changed.
10. **The mutation guard** (`no-silent-mutations.test.ts`) accepts only a direct `runAction`. The new writes go through a small wrapper around it, so their files are not on its list.

One private note for the orchestrator: look at `apps/api/src/routes/c2c/connections.ts`, `apps/api/src/services/c2cQueuedAuthorization.ts` and `apps/api/src/jobs/c2cBackupWorker.ts`.
