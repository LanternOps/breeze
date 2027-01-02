| Point | Result |
|---|---|
| 1. Code field of the second-factor prompt | **Fixed now.** `readOnly` instead of `disabled`, keeps the focus, is empty once the attempt has ended; Enter held down sends one request. |
| 2. Retry of a finding's run history | **Fixed now.** `runsReading` goes to `ReadFailed` as `retrying`, and is cleared in the effect clean-up too. |
| 3. Function field of a device | **Fixed now.** Escape leaves the field and puts the focus back on Edit, not while it saves. The source chip uses `CHIP_TONE`. |
| 4. Time zone of the backup checks | **Fixed now.** Optional `timezone`, passed by `DeviceBackupTab.tsx`. |
| 5. Quote line while it is added | **Fixed now.** Text fields are `readOnly`, selects, checkboxes and radios `aria-disabled` and without effect. An AI answer that comes late no longer fills the form. |
| 6. Acknowledgement of an agent that acts alone | **Fixed now.** `ackMissing` marks the box after a refused Next. |
| 7. Activities searched in another language | **Fixed now.** The page sends `searchActions`; the route takes at most 100 and the service looks only for codes it knows. One part is left, see "Lines for files of others", 1. |
| 8. "Open web page" on every printer | **Fixed now.** Hidden where the scan found no page. Ports never scanned, or an older API: the button stays. |
| 9. Dashboard asks for what it may not read | **Fixed now.** Without `alerts:read` or `tickets:read` nothing is asked for and the cards are left out. |

Branch: `fix/small-lines-after-reviews`, from `fix/shared-parts-joined-50`. No pull request is open. No migration, no new words in the language files.

## Deviations

1. **Point 1:** the field is emptied also when no answer came (connection lost), not only after an answer. The server may have used the code, and a second try with it could only fail. The focus returns to the field only if the person has not gone on to something outside the prompt.
2. **Point 3:** the sources "manual" and "detected" are now neutral and "AI" is the information tone. `CHIP_TONE` has no other tone that means a source.
3. **Point 6:** the box is marked only after a refused Next, not as soon as the step opens.
4. **Point 8:** `NetworkAssetPrinterFacts` (`packages/shared/src/types/networkAssetList.ts`) was not in the brief, so `printerRows.ts` reads the field with a cast; see "Lines for files of others", 2.
5. **Point 9:** the stored permissions are those of the sign-in. A person who was given a right later would have lost cards they see today. So when a right is missing, the dashboard reads `GET /users/me` once per opening before it leaves a card out. If that read fails, it asks as before and the server decides. New file: `apps/web/src/components/dashboard/useReadRights.ts`.
6. **Point 9:** alert tiles that the server refuses although the person holds the right still show "—", as today. Only tiles that were not asked for are left out.
7. **Two commits that belong to no single point.** `db6b7c1694` corrects a test of the dashboard that was already red on the base branch: the menu entry "Breeze AI for Office" now also needs `organizations:read`, and the role in the test did not have it. `1001788306` holds what the review found.

## Checks

All on the finished branch.

| Check | Files | Tests |
|---|---|---|
| Web: the folders `shared`, `fleet`, `devices`, `backup` | 719 of 719 passed | 13,200 |
| Web: `billing/quotes`, `settings/aiAgents`, `dashboard`, `networkAssets`, `monitoring/printers`, all of `src/lib`, and every other test that reads the source from disk | **613 of 614 passed** | 10,639 passed, **3 failed**, 1 todo |
| `npx astro check` | 7,234 | 0 errors, 0 warnings |
| `packages/shared`, whole | 438 of 438 passed | 10,372, 1 skipped |
| API: device routes, printer route, the services behind them | 138 of 138 passed | 2,734 |
| API against a real database: every suite that names the changed route or services | 9 of 9 passed | 88 |
| `pnpm pre-pr` | 80 of 81 passed | `golangci-lint` failed for want of the system header `pcap.h`. With `libpcap-dev` installed it ran alone: 0 issues. No Go file is changed. |

**The 3 failures are not from this branch:** `src/lib/__tests__/siteLimitPages.test.tsx`, "AI for Office: organizations". The same 3 fail on the base branch `fix/shared-parts-joined-50`. The test expects a "Policy" control in the row of an organization, and the page does not show one. The file is not ours, so it was left; CI stays red until it is corrected.

**Not run:** the whole web and API suites, and no CI, since no pull request is open. Node was 22.24.0; the repository pins 22.23.4.

**Seen in a browser, with the keyboard alone** (Chromium, the real components on a temporary page with made-up answers of the server, since removed):
- Point 1: 41 key events of Enter held down gave one request; typing while it was checked changed nothing; after the refusal the field was empty and had the focus; the next code went through.
- Point 3: Escape from the list and from Save led back to Edit; Escape while saving did nothing.
- Point 5: Enter twice on Add gave one request; typing and the arrow keys changed nothing while it was added; then the form was empty.

Points 2, 4, 6, 7, 8 and 9 were not looked at in a browser.

**Review:** one reviewer read the finished diff and found no severe defect. Fixed: the late AI answers of point 5, the focus of point 1, queued commands of a type without a name in point 7. Left: with no stored permissions at all, `/users/me` can be read twice at the same time (harmless; joining the two needs `stores/auth.ts`).

## What was seen red

Each test failed before its change, for the reason it is there for.

| Point | Red before the change |
|---|---|
| 1 | 4 tests: field disabled, two requests instead of one, no focus, old code still there. Later 1: focus taken from another control. |
| 2 | 2 tests: Retry did not say that it waits. Without the clean-up, the test with another finding fails. |
| 3 | 2 tests for Escape, 1 for the colours. "Escape does not leave while it saves" passed before too; it is a guard. |
| 4 | 3 tests: times in the zone of the browser. |
| 5 | 1 test: 18 fields could be changed. Later 2: a late AI answer filled the form. |
| 6 | 4 tests: no `aria-invalid`. |
| 7 | 6 tests in the page (2 of them in German), 4 against a real database. Later 1: a queued command without a name was not found. |
| 8 | 1 test in the list (button shown although no page was found), 1 against a real database (field missing). |
| 9 | 5 tests: asked without the right, tiles shown. |

## To look at in a browser

1. **Second factor.** Data: an account with an authenticator app, a device with a stored recovery key. Reveal the key, type a wrong code, hold Enter. Expected: one sentence about the wrong code, empty field with the focus.
2. **Finding.** Data: a fleet finding with past runs. Block the read of its runs in the browser tools, open the finding, press Retry. Expected: Retry shows that it waits, and can be used again after the failure.
3. **Device function.** Data: a device with a function. Edit, then Escape. Expected: focus on Edit. Look at the chip of a function set by hand, detected and set by AI, in light and dark.
4. **Backup checks.** Data: a device whose site has another time zone than yours, with at least one check. Expected: the times of the checks agree with the rest of the tab.
5. **Quote line.** Data: a draft quote with a line table. More details, Manual line, fill it in, Add with a slow connection. Expected: dimmed fields that take nothing, then an empty form. Also start "Look up product" and press Add before it answers.
6. **New AI agent.** Choose the mode that acts alone, do not tick the box, press Next. Expected: the box is announced as invalid, and no longer after it is ticked.
7. **Activities.** Data: a German account, a device that was changed. Search "Gerät aktualisiert", then "Gerat", then "Befehl in Warteschlange". Expected: the entries that the list shows under these words.
8. **Printers.** Data: one printer with an open web port, one scanned without, one never scanned. Expected: the button is missing only on the second.
9. **Dashboard.** Data: a role with `devices:read` only, and one with `tickets:read` too. Expected: no alert tiles, no list of alerts, no refused request in the browser tools. Then give the role `alerts:read` and reload without signing in again: the alerts are there.

## Decisions for the owner

1. **The dashboard without alerts leaves two thirds of a row empty** beside the device status. This is the same today after a refusal. Recommendation: let the status take the whole row, in a later change.
2. **A right given while the dashboard stays open** appears after the next reload, not within a minute as before. Recommendation: accept it; the other way is to read the account every few minutes.

## Lines for files of others

1. `apps/web/src/lib/auditFormat.ts`: export `AGENT_COMMAND_NAMES`. Then `activitySearchCodes.ts` can find a queued command by its whole shown name, such as "Befehl in Warteschlange: Restart service". Today the words before the colon find all queued commands, and the whole name finds only commands with an entry of their own in the language files.

   ```ts
   export const AGENT_COMMAND_NAMES: Readonly<Record<string, string>> = {
   ```
2. `packages/shared/src/types/networkAssetList.ts`, in `NetworkAssetPrinterFacts`; the cast in `webPagesOf` can go then:

   ```ts
   'serialNumber' | 'state' | 'stateReason' | 'lastPolledAt' | 'lifeCount' | 'pages30d' | 'pages30dPartial' | 'errors' | 'supplies' | 'webPages'
   ```
3. `apps/docs/src/content/docs/features/printer-supplies.mdx`, line 34, in place of the sentence that begins with "**Open Web UI** on the row":

   > **Open Web UI** on the row opens the printer's own web page through an agent on its network. It is missing when the network scan found no web page; for a printer whose ports were not scanned it stays, and says on a press if there is none.
4. `apps/web/src/components/fleet/FindingDrawer.tsx` is ours, but this was not in the brief: the sentence that the latest runs could not be read stays when one goes to another finding and back, although the history was then read anew. Clear `runsFailedFor` when the whole finding has loaded. The clean-up test of point 2 relies on today's behaviour and needs a change with it.

5. `apps/web/src/lib/__tests__/siteLimitPages.test.tsx` or the page behind it: red on the base branch, see "Checks". Whoever changed the list of organizations of AI for Office should say whether "Policy" belongs in the row.

## Release note

- The Activities of a device can be searched by the words shown in your own language.
- Printers offer "Open Web UI" only where a web page is possible.
- The dashboard shows alert and ticket numbers only to people who may read them, without refused requests in the background.
- Smaller repairs: the second-factor prompt empties a refused code and keeps the focus; a new quote line takes no change while it is added; Escape leaves the function field of a device; backup checks show their times in the time zone of the device's site.

## Pull request text

**Title:** fix: small lines that the reviews left

**Body:**

## Summary

- A device's Activities are searched by the names shown in the person's language. `GET /devices/:id/events` takes an optional `searchActions` (at most 100 codes, unknown ones are passed over); without it the route answers as before.
- Printers offer "Open Web UI" only where a page is possible, and the dashboard asks for alerts and tickets only with the right to read them.
- Keyboard, screen reader and late answers: the second-factor prompt, a finding's run history, a device's function, a new quote line, the acknowledgement of an AI agent. Backup checks use the time zone of the device's site.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration; the new parameter and the new field `webPages` are optional for an older page and an older API.

**Blast radius:** the dashboard, and the search in a device's Activities.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, each seen red before its change
- [x] Manual testing: the second-factor prompt, the function field and the quote line with the keyboard alone in Chromium, against made-up answers of the server

- Web, `packages/shared`, API and real-database tests of the changed parts pass, except 3 in `siteLimitPages.test.tsx` ("AI for Office: organizations") that fail on the base branch as well
- `astro check`: 0 errors

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved (`settings/aiAgents` only marks a missing acknowledgement)
- [x] UI: no new page, list, overlay, tab strip, search box or formatter

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutzSJuSDUBX1xFGhgA
