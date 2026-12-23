# Handoff, round 2: cloud backup and the leftovers of the backup page

- Pull request: https://github.com/LanternOps/breeze/pull/15130
- Branch: `fix/c2c-manage-and-backup-leftovers`, tip `2dba5bcd66`; reviewed at `ab48bb0f84`
- Web only. No API file, release note draft or changelog was touched.

## Each point

| Point | State | What was done |
|---|---|---|
| 1. Late answer of the timer | done | An answer counts only while its recovery is the one followed. The first list also no longer replaces a recovery created meanwhile. Tested with SERVER-A and SERVER-B, and that B is read next. |
| 2. Remove question | done | Says: active ones stay active, switch them off or delete them under the tab (named as the tab is), and no way back: the connection has to be added again. Row and edit form of a configuration name a removed connection; the advice to switch it off stands only while it is active. 8 languages. |
| 3. Passed test | done | Only the page's own sentence. The server's text stays for a failed test. The tests use the real sentences of the server. |
| 4. Tests for the row and kept values | done | See "Faults that must fail". |
| 5. Test running at removal | done | No result under a removed connection, also if the list cannot be read again or somebody else removed it. |
| 6. "Set a new value" left empty | done | Sends nothing and names the missing field. "Keep the stored value" takes it back. An empty list of users is not sent: at least one address. The same for a retention with both fields emptied. |
| 7. Active at once, old day | done | The form says it. Weekly to daily drops the day; the same for the time with hourly. |
| 8. SQL Server | done | Every row links its device. Backup Now has its own message, which a discovery or a read does not remove. No answer and 504 are "not known", with the list read again. Two presses send one request. |
| 9. Item list | done | Page 1 for a filter chosen again. |
| 10. Wizard | done | Another provider clears scopes, tenant, client id and secret. A late answer after closing only has the list read again and does not lead away; the same after going Back. |
| 11. German texts | done | "Ziel wiederherstellen", "Stellen Sie eine andere Verbindung wieder her" and "Zurück zum ursprünglichen Mieter" are gone with the choice of a target. es-419, it-IT and tr-TR had the same mistake for "Restore target"; gone too. "Mieter-ID" in the wizard is now "Mandanten-ID"; fr-FR "Locataire ID" is "ID du locataire". |
| Decision 6 | done | The browse dialog has no choice of a target and no longer reads the connections. |
| Decision 9 | done | The empty text of the items no longer says "Run a sync". The docs page stays. |

## Faults that must fail

Each was put into the code by hand and the named suite went red (15 of 15): Edit, Delete and Remove on the first row of the present list; an unreadable value sent; extra keys not recognised; the organization left out of the wizard's save, the consent link, the storage list and Backup Now; a removed connection offered; an older SQL Server list landing last; the late answers of point 1 (two); a result under a removed connection (two).

## Seen red

- 33 tests before the code, for the missing behaviour or text.
- 6 tests for the findings of the review.
- Green from the start, because the code was right: the tests of point 4 and the two for an empty SQL Server list. The former were checked with the faults above.

## Review

Review run: in-session reviewer subagent, on the first commit of this round. Seven findings and one test that did not cover its title.

- Fixed: Back in the wizard during the consent request; an error of one provider in the steps of the other; "the list was read again" although a newer read failed; the advice at a configuration that is off; the mistitled test.
- Left: see the decisions below. The fixes were not reviewed a second time.

## Checks

| Check | Result |
|---|---|
| Web suites of the brief, two shards | 3030 passed, 1 todo |
| `eslint` on the changed files | clean |
| `pnpm pre-pr`, complete, after the last code change and the merge of `main` | 57 passed, 0 failed, 0 skipped |

One more commit reached `main` after the last push; it is not merged here.

One locale test ran into its 5 second limit in the first run after the merge, while another check was still using the machine. The whole shard passed on the next run.

## Refused calls

None.

Every comment gets a footer added by the environment, also the one that asks for the security review.

## Not verified

- Nothing was looked at in a browser or against a running API. All answers in tests are mocked.
- No real Microsoft 365 or Google tenant and no real SQL Server.
- The whole web suite, the API suites and the integration suites were left to CI. No API code changed.
- The translations are machine-drafted and were not read by native speakers.

## Decisions for the owner

1. **A new configuration without users** is still allowed, because the create schema leaves them out and nothing says what that means. The form makes no claim about it. Should it ask for at least one address too?
2. **A stored retention can no longer be emptied completely** in the form, like a schedule: what an empty one means is not decided.
3. **Names of SQL Server devices** come from the list of discovery targets, because the instances carry only the device id. A device without a present SQL Server policy shows as "Device" with the start of its id, linked. A name in the answer of the route would solve it.
4. **Backup Now** keeps the usual limit of 30 seconds for a request, while the route may wait longer for the device. After that the page says "not known".
5. **Backup chains of SQL Server**: the page expects `databaseName` and `snapshots` in `GET /backup/mssql/chains`, but the route returns the rows of `backup_chains`, which have neither. By reading the code, the tab would fail to draw once a chain exists. Not changed; it was there before and is not in the brief.
6. **Older texts of the wizard** that could be better: de-DE "Kunden-ID", "Einwilligung konnte nicht generiert werden URL" and the item type "Chatten"; tr-TR "Yazar:" for the authentication; es-419 "Cliente ID"; fr-FR "Aucun consentement URL rendu".
7. **A test that is refused or gets no answer after its connection was removed** still shows its short message. No result stays in the page.

One private note for the orchestrator, as in round 1: `apps/api/src/routes/c2c/connections.ts`, `apps/api/src/services/c2cQueuedAuthorization.ts` and `apps/api/src/jobs/c2cBackupWorker.ts`. And one more file: `apps/web/src/components/backup/RecoveryBootstrapTab.tsx`.
