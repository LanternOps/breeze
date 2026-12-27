# Handoff: lists and records, small faults seen in a browser

PR: #15423, https://github.com/LanternOps/breeze/pull/15423 · branch `fix/list-and-record-details` · base `main` · `Refs #14905`

## The points

| Point | Held on main | What changed | Test | Seen red |
|---|---|---|---|---|
| 1 Actions that end in a refusal | yes | Documents tab (Replace, Delete, portal tick box), organizations menu (Archive, Restore, Merge), ticket queue (bulk bar, tick boxes, New ticket), discovered assets (approve, dismiss, tick boxes) are shown only with the permission, and not while permissions load | tests of each of the four parts | yes, 11 failed |
| 2 Ticket link in lower case | yes | The comparison with the address ignores case, as the look-up does | tickets page tests | yes, 2 failed |
| 3 "None match" titles | yes | One rule: the title names the thing (`object` is a required property of the shared states). `ObjectList` with all its rows at hand and none of them says that there is nothing yet | `ObjectList`, states and list tests | yes, 8 failed |
| 4 Scripts: error and names | yes | The filter bar stays while the list is read and when that fails, with the shared error state and no raw server text; a long organization name goes on its own line and is cut there | `ScriptsPage.failedReads`, `ScriptList` | yes, 5 failed. The loading case was added after the fix and was not seen red |
| 5 Patches: source, buttons | yes | Source in the words of the filter (an unknown source as it came); buttons wrap instead of being cut | `PatchList` | yes |
| 6 Backup link | yes | A link with a filter brings the list into view once; the "View all" button and Back do not | `BackupDashboard` | yes |
| 7 `SearchBox` width | yes | Grows with the bar up to 24rem; its base width is unchanged | `FilterBar` | yes |
| 8 Advanced, refused value | yes | The row stays with the person, the list keeps its filter, and the reason stands under the rows | `FilterBar` | yes |
| 9 Narrow windows | yes, all seven | Organizations, monitors, webhooks, baselines, flow form (with the device conditions in it), service principal keys | markup tests in each, plus `filters/narrowWindow` | yes |
| 10 Discovery | yes, both | An emptied day of the month is refused with a message; the list of changes says that it leaves out acknowledged ones and offers them | `DiscoveryProfileForm`, `NetworkChangesPanel` | yes |
| 11 Access reviews | yes | "Completed" shows the day in the time zone of the reader | `AccessReviewPage.decisions` | yes |
| 12 Service principals, tooltip | nothing to fix | Issue key and Rotate on a disabled principal give the same reason; a test now says so | `PartnerServicePrincipalsPage.keys` | no, it passed at once |
| 13 PSA Edit | **no, dropped** | The form already disables Test and says why as soon as the address or the credentials are typed | none | |
| 13 Flow editor | yes | Save on an unchanged flow says that nothing changed. "Save and enable" does not claim a save either | `FlowEditorPage.firstSaveNotice` | yes |
| 14 Device picker | yes | Now `components/shared/DeviceConditionPicker` with its strings in `common` | moved with it | no, a move |
| 15 `DRPlanEditor.test.tsx` | left out | Done by the orchestrator in its own PR; `components/dr` is untouched | | |

Changed lines without locales and tests: 389 added, 206 removed in 75 files, so well below the limit of 1,500.

#15398 reached main during the work. It was merged into the branch and both sides were kept (conflicts in `PatchList.tsx` and two test files). None of the files owned by other branches is changed.

## Checks

| Check | Result |
|---|---|
| Whole web suite, `vitest --run --shard=N/4`, N = 1 to 4 | 3,017 files, 47,080 passed, 1 todo, 0 failed |
| `components/dr` after the next merge of main (its only web change) | 4 files, 76 passed |
| `pnpm pre-pr` after that merge (eslint, contracts, web typecheck) | 58 passed, 0 failed, 0 skipped |
| `eslint src` in `apps/web` | clean |

After `pre-pr` one more commit of main was merged, which changes API files only. The API suite was not run: no API file is changed here. CI had not finished when this was written.

The review fixes were seen red too: 5 failed (backup link twice, flow editor twice, refused rows once). The button in the "no profiles" text was tested after the fix.

## Review

Review run: in-session reviewer subagent. It read the diff and ran nothing. No blocking finding, ten smaller ones. Nine were fixed (two in the scroll of the backup link, one in the refused rows, two in the flow editor, the status regions, a missing test, the acknowledged changes without a profile, a comment). One is left: see the backup page under "Not verified".

## Not verified

- The whole application against a running API. The layout was looked at in Chromium with small pages that mount the real components on made-up data.
- Safari, Firefox and a screen reader.
- Translations by a native reader, in all seven languages.
- The backup page when its health summary arrives after the list: Chromium keeps the place, a browser without scroll anchoring may not.

## Decisions for the owner

1. A list filtered by the server cannot know that nothing exists at all without a second request. With a filter on it still says "none match". Is a second request wanted?
2. Source and OS of a patch are columns from 1800 px (before: 1536 px), because the German buttons need the room. Below that they stand under the name.
3. In access reviews other moments (last active, reviewed at, also in the CSV) still use the UTC day. The point named only "Completed", so they are unchanged.
4. A link to failed backup jobs that is followed while the full list is already open does not scroll.

## Other

- One private note for the orchestrator: `apps/api/src/routes/orgDocuments.ts` and `apps/web/src/components/organizations/board/OrganizationsBoardPage.tsx`.
- Refused calls: none.
