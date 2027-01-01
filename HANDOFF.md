# Handoff: script, flow and patch pages

Branch with the work: `fix/script-flow-patch-rest` (from `origin/fix/shared-parts-joined-11`, `6d95dd22`). No pull request is open, as asked.

## Findings

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | list of flows (`FlowsPage.tsx`) | organization was text, or the word alone | fixed | name of the organization, a link for a person who may open it |
| 1 | flow editor (`FlowEditorPage.tsx`) | nothing said whose flow it is | fixed | badge beside the title of a stored flow |
| 1 | runs and deliveries of a flow (`FlowRunsTab.tsx`, `FlowDeliveriesList.tsx`) | organization was plain text | fixed | same link |
| 1 | page of a run (`FlowRunPage.tsx:103`, `flowRecordHeader.tsx:50`) | organization in the header | was fixed already | |
| 1 | list of scripts and list of all script runs (`ScriptList.tsx`, `scriptRunColumns.tsx`) | script of one organization, of the partner or built in | fixed | the existing words, the organization is a link |
| 1 | runs of all scripts (`ScriptExecutionsPage.tsx:265`), script page (`ScriptEditPage.tsx`, header badge), details of a run (`ExecutionDetails.tsx`) | organization | was fixed already | |
| 1 | runs of one script (`/scripts/<id>/executions`) | rows do not say whose device it is | needs the API | `GET /scripts/:id/executions` sends no organization of the device |
| 1 | page of a script proposal | does not say whose it is | needs the API | `GET /ai/script-proposals/:id` sends no organization |
| 2 | flow pages: step list, step titles, timeline of a run | kinds of step were names from the code | fixed | the code name stays as `title` |
| 2 | flow overview, usage, enable and run dialogs | input types, permissions, month, units in English | fixed | |
| 2 | flow editor | own English reason when the check of a draft failed | fixed | `components/flows/api.ts` left: changed elsewhere |
| 2 | run dialog, test run, library, import, form of a script | refusal codes, systems, languages, units, the browser's "Failed to fetch" | fixed | |
| 2 | script form | 28 explanations of dangerous patterns are English | left | they come from `packages/shared`, outside this package |
| 2 | script list, form | the suggested categories ("Maintenance", ...) are English | left | stored text that a person can type; see Decisions |
| 2 | AI steps in flows | catalog tools keep their code name | left | the catalog has no translated names |
| 2 | `ScriptTagManager`, `ScriptCategoryTree`, `ScriptTemplateGallery` | not looked at in depth | left | no page mounts them |
| 3 | `/ai-script-proposals/<id>` and the approval card | two views, two vocabularies | fixed | `ScriptProposalParts.tsx` holds the facts for both; lists below |
| 4 | `/scripts/<id>`, `/scripts/new` | links of the page asked with the browser's box | fixed | ways out below |
| 5 | `SoftwarePage.tsx` | header and tabs by hand | fixed | `PageHeader`, `OverflowTabs` |
| 5 | `PatchesPage.tsx` | tabs by hand | fixed | its header was `PageHeader` already (`PatchesPage.tsx:966` of the base) |
| 5 | `DeploymentProgress.tsx:449`, `DeploymentWizard.tsx:2095`, `SoftwareVersionManager.tsx:1091`, `fleetDeployment/FleetRequestView.tsx:53` | heading by hand | left: changed elsewhere | files of `components/software` that are not ours |
| 5 | `SoftwareCatalog`, `DeploymentList`, `RingEditor` | header | was fixed already | they use `PageHeader` |
| 6 | patch details (`PatchDetailsDrawer.tsx`) | the source was the code (`third_party`) | fixed | |
| 6 | patches and rings without a name (`patchHelpers.ts`) | "Untitled" in every language | fixed | |
| 6 | dates on all patch pages | formatted in the component | was fixed already | no `toLocale…` or `Intl` is left in `components/patches`; all use `lib/dateTimeFormat` |
| 6 | approval dialog (`PatchApprovalModal.tsx`) | browser's English when no answer comes | was fixed already | `runAction` gives the translated sentence; tried with a lost connection |
| 6 | bulk bar of `PatchList.tsx` | shows the message of the error | was fixed already | `PatchesPage.tsx` throws translated sentences for every case |
| 6 | patch jobs (`PatchJobsList`, `PatchJobDetail`, `PatchJobResultsList`) | not checked | left: changed elsewhere | |
| 7 | Held versions (`HeldVersionsTab.tsx`) | own table | fixed | `ObjectList` with search, order, pages, `held.` in the address, one menu per row, cards on a phone |

The folder `components/scriptProposals` in the brief does not exist; the pages are in `components/scripts`.

### Closed or open

1. **open**: the runs of one script and the page of a script proposal need an organization in the server's answer.
2. **open**: the explanations of dangerous patterns (`packages/shared`), the names of catalog tools and the stored categories are still English.
3. **closed**
4. **closed**
5. **open**: four pages of `components/software` still draw their own heading and belong to another package.
6. **open**: the three patch job files were not checked, they belong to another package.
7. **closed**

### Point 3: what each view had

| only the page had | only the card had | now |
|---|---|---|
| run-as, timeout, language | | both |
| why the scan rejected the script | | both |
| how the result is checked, as a sentence; names of what it touches | raw kinds and codes | both, the page's words |
| device with link, system, state, and the note that there may be others | name only | both |
| status; saved script as a link; detail of the check | | both |
| | "Reviewed, not run yet" | both |
| | what it takes to acknowledge a dangerous pattern | both |
| exact end of the time to decide | time left, in minutes | both show both |
| "no AI review is recorded" | a risk of "medium" that nobody gave | both say that there is no review |
| the runs | | stays on the page; the card links to the page |
| | approve, reject, request changes, acknowledge, run or save without review | stays on the card; the page links to it ("Review in Approvals") |

No new request: both still read `GET /ai/script-proposals/:id` once (pinned by a test). Links on the card open a new tab, so a typed note stays.

### Point 4: ways out with unsaved edits

| way | how it asks |
|---|---|
| Cancel, Duplicate, Delete | in the page (was right already; Delete asks its own question) |
| "Scripts" in the breadcrumb, Execution History, the organization, links of the provenance panel and of the test run | in the page (fixed) |
| typing while a copy is made, then the copy is ready | in the page (fixed) |
| Run | off while there are unsaved edits, with the reason (was right already) |
| side menu, command palette, switch of the organization | browser's box: must stay, these parts are outside the page and `lib/unsavedWork.ts` answers while the click runs |
| Back, Forward | browser's box: must stay, the step has to be answered at once |
| closing or reloading the tab | the browser's own question: nothing else is allowed there |

## What to look at in a browser

Nothing below was done by hand. Sign in as a person of the partner with all rights, unless said otherwise, and look at 390, 1024 and 1280 px.

1. `/flows`, all organizations in view, one flow of an organization and one of the whole partner: the name opens the organization; the partner's flow says so in words.
2. The editor of a stored flow: the badge beside the title. A new flow has none.
3. `/scripts` and the list of script runs, same data: as in 1. Again as a person who may not open organizations: plain text, no link.
4. Switch to German: a flow with an alert, a script and an AI step, its run page, its usage; the enable dialog with a permission that is missing.
5. A script proposal in review with two devices, a dangerous pattern and a finding with a line: the page and the card on `/approvals` say the same. Open a link on the card while a note is typed: the note stays.
6. Proposals whose scan was rejected, whose review failed, and one saved without a run: both views.
7. `/scripts/<id>`, change the text, then click "Scripts", Execution History, the organization and a provenance link: one question in the page each time; Cancel keeps the text. Then the side menu and Back: one browser box each. Ctrl+click opens a tab without a question.
8. Duplicate, type while the copy is made: asked before the copy opens.
9. `/software`: two tabs, arrow keys change them, Back returns; a filter of the inventory survives a visit to Policies.
10. `/patches` with all tabs: on 1024 px those that do not fit are under More; on a phone the strip scrolls to the open tab.
11. `/patches#held-versions` with an automatic hold for one organization, a manual hold with a note and an advisory, more than 50 in all: search, sort, page 2, reload keeps them; the menu of the first has "Hold for all"; Release asks first. On a phone: cards with the same facts and Release.
12. The same as a person who may not manage partner-wide state: rows, no action.
13. Details of a third-party patch in German: "Drittanbieter".

## Release note

The held versions of patches can now be searched, sorted and paged, and work on a phone. Script and flow pages name the organization and link to it, and a script proposal shows the same facts on its page and in Approvals.

## Decisions for the owner

- **Script categories.** They are stored text, and a person can type their own. Translating only the display would show one word and search or save another. Recommendation: keep them, and decide on built-in categories with keys as a change of its own.
- **Organization switch on Held versions.** The search of the tab is dropped, as on the other tabs with rows of their own. Recommendation: keep.
- **Saved script proposals.** The answer of the server does not say whether a saved script was verified or saved without a run. Both views therefore say nothing about the check. Recommendation: send the stored result of the check for a saved proposal.

## What was asked and where it stands

- Seven points: see the table. Requests that reach devices are unchanged; those of the held versions were pinned first and passed on the old table too.
- Branch pushed: yes. Pull request: not opened, as asked. Nothing merged or closed.

## Deviations

- The environment named another branch (`claude/script-flow-patch-rest-zyxv7g`). The brief names `fix/script-flow-patch-rest`, so the work is there.
- `components/ai/ScriptProposalApprovalCard.tsx` is not in the list "Yours". Point 3 names the card, so it was changed; `ai/scriptProposalWords.ts` had no use left and is gone.
- `PatchesPage.tsx`: the tab strip was replaced by one line, and a panel was put around the content (two lines). The lines inside keep their indentation so that the diff stays small.
- Tests of `SoftwarePage` and two Playwright specs were adapted to the new controls.
- `lib/scriptExecute.ts` still passes on the text of an unknown error; its caller in the run dialog no longer does. The run on a device group (`components/devices`) uses it too: left, changed elsewhere.

## For the next waves

- `OverflowTabs` puts all tabs but one under More where the width is 0, as in jsdom: import `components/patches/wideTabsTestKit.ts` in a test that clicks a tab.
- `useAskedLinks` (`components/scripts`) is how a page with unsaved edits asks for its own links in the page. It is written for any page and could move to `hooks/`.
- `held.` is taken as prefix of the held versions list; `held=` stays the ring filter of the patches tab. `patchesHash.ts` was not ours: the constant is in `HeldVersionsTab.tsx` and could move beside the others.
- `scripts/ScriptProposalParts.tsx` is the place for every fact of a proposal.

One private note for the orchestrator: `apps/web/src/components/shared/record/RecordHeader.tsx`.

## Checks

| check | result |
|---|---|
| tests of `components/scripts` (64 files), `flows` (51), `patches` (58), `ai` (54), `approvals` (20), `software` (105), `src/lib/__tests__` (61), `src/lib/i18n` (24), `src/locales` (32) | 469 of 469 files ran; 8581 tests passed, 1 todo, 1 failed: `ComplianceDashboard.requests.test.tsx` ran out of its time while several runs went at once. This branch does not change that page. Alone: 5 of 5, twice |
| `components/shared` | 124 of 124 files, 1924 passed. Ran before the fixes of the review, which do not touch that folder |
| tests that read the source from disk | 204 of 204 files ran: those in `src/lib` and `src/locales` with the first row, the other 123 in a run of their own after the last change: 2971 passed |
| `pnpm pre-pr` after the last change | 67 passed, 0 failed, 0 skipped (contracts, lint, typecheck, `astro check`) |
| docs | searched for the changed controls; the steps for holding a version are still right, nothing to change |
| API checks | not run, the API did not change |

Seen red first, for the right reason: names of organizations (11 tests), words on flow pages (6) and on script pages (3), the refused target of a test run and the lost connection in the run dialog (2; for the test run only the expectation was changed together with the code, it was not run red), the two views of a proposal (9, later 2 more), the links of the editor (4, later 1 more), tabs and header (software 21, patches 3), source and names of patches (2), the list of held versions (11; its 4 request tests were green on the old table, as they should be).

Refused calls: none.

### Not verified

- Nothing was looked at in a browser, and no screenshots were made; see the list above.
- Playwright: `patch-held-versions.spec.ts` and `dashboard-clickthrough.spec.ts` were adapted, not run.
- Integration and API suites: left to CI.

## Review

Review run: in-session reviewer subagent

Six findings, all fixed: the card hid that a proposal with a failed review was replaced since (fixed while the review ran); "Verification pending" for a script saved without a run; a Playwright line that still asked for `aria-current`; an open question of the editor could change its destination; the destination could be an old one; the two tab strips had no name for a screen reader. The saved script, the destination of the question and the names of the tab strips got tests that were seen red. The replaced proposal, and a failed review that comes without a reason, got tests after their fix, so those were not seen red. Requests and ids of approvals, holds and runs: no finding.

## Pull request text

Title: `fix(web): finish the script, flow and patch pages`

Labels: none. Target: `main`.

````markdown
## Summary

- Script and flow lists and records name the organization and link to it; flow and script pages no longer show names from the code, fixed English or the browser's error text.
- The page of a script proposal and its approval card are built from the same parts, so a person who decides reads the same facts in the same words. Each still sends one request.
- The links of the script editor ask about unsaved edits in the page. The side menu, Back and closing the tab keep the browser's question.
- The patch and software pages use the shared page header and tabs. Held versions are a shared list with search, order, pages, an address of their own and cards on a phone; its requests are pinned by tests and did not change.

## Linked Issues

Refs #14970, #14968, #14905

Still open, and why: the runs of one script and the page of a proposal cannot name the organization until the server sends it; explanations of dangerous patterns come in English from `packages/shared`; four pages of `components/software` still draw their own heading.

## Merge Danger

**Door:** two-way

**Blast radius:** script, flow, patch and software pages, and the approval card of a script proposal

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 469 of 469 files of the changed folders, `lib/__tests__`, `lib/i18n` and `locales` ran, 8581 tests passed; one test of a page that this branch does not change ran out of time under load and passes alone (5 of 5, twice). `components/shared`: 124 files, 1924 tests. Tests that read the source from disk: 204 of 204 files ran and passed.
- [x] Added new tests: organization names, words in German, both views of a proposal, leaving the editor, the list of held versions and its requests
- [ ] Manual testing
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped (contracts, lint, typecheck, `astro check`)

Not verified:

- no page was looked at in a browser
- `patch-held-versions.spec.ts` and `dashboard-clickthrough.spec.ts` were adapted to the new controls, not run
- integration and API suites are left to CI

Review run: in-session reviewer subagent (six findings, all fixed)

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Pages and lists: no new page. Held versions is a list page on `ObjectList`, `SearchBox` and `PageHeader`; the patch and software pages use `OverflowTabs`; the editor asks with `ConfirmDialog`. Hand-written tables: one less. Tab strips: two less. Overlays, search boxes and formatters: none added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburhkQZnrHrb5BxSscA
````

## Round 2

Eight points of an independent review, on the same branch, one commit per point, plus one commit that adds a new text to the list of proposal texts that a locale test reads. Nothing merged, no pull request opened.

| point | result | what was done | commit |
|---|---|---|---|
| 1. A save that ends while the question is open | fixed | The question closes and the link that was clicked is followed, after Save and after the save before a test run. Edits typed after the save began, or a save that failed, leave the question open. | `b1f27c37` |
| 2. A departure that does not happen | fixed | The edits are guarded again: at once when the person chose to stay, after one second when the next page was stopped. | `3d62d389` |
| 3. Columns that can be hidden | fixed | The version column is locked. The one organization stands in the cell of the package. | `6c852497` |
| 4. A click on the open tab | fixed | The address and the list stay as they are, on every tab. | `d80113e0` |
| 5. Who is offered Hold, Hold for all and Release | fixed | A person with `devices:execute` and the right for partner-wide settings. | `98b67984` |
| 6. Refusals of a test run | fixed | The sentence for the kind of refusal; an unknown code stands behind it in brackets. Two new sentences in all 8 languages. | `eb6a6a72` |
| 7. Facts of a proposal that the web does not know | fixed on the web, one part needs the API | Risk, recommendation and severity are shown as sent, in amber, on the page and on the card. | `def82483` |
| 8. Badge without a name yet | fixed | Text until the name is known, then the link; the same on the flow pages, which use this badge. | `0d5f52c3` |

Tests that were missing: Ctrl click, Cmd click, the middle button and a link to a place on the same page are in `ScriptEditPage.leaving.test.tsx`. The rows after Release, Hold a version and Hold for all are in `HeldVersionsTab.list.test.tsx`, against a server that changes its list with each write. They were green at once: they pin what was right.

### Decided otherwise, and why

- **1, more than asked.** A save that ends after Discard no longer sends the person to `/scripts` while the chosen page is loading. And a link clicked while a copy is made, by a person who already gave up the edits, is followed instead of the copy.
- **2, one second.** The browser may be loading the next page by itself. Guarded at once, it would ask a second time. `lib/unsavedWork.ts` waits as long; that file did not change.
- **3, always and only there.** A cell does not know which columns are shown, so the sentence is always in the cell of the package. It is no longer under "Why", or each row would say it twice. The words are the same, and the search still finds the organization.
- **4, every tab.** Patch jobs had the same fault, and so did Missing apps. Update rings did not. One rule for all tabs replaces the two exceptions.
- **6, the test run only.** The run dialog and the device pages keep their sentences: the dialog has the kind of refusal beside the name and the code as a tooltip. An unknown code stands behind the sentence for its kind and not behind the general one, which says "refused" also for a device that was skipped.
- **7, a severity that is missing** reads "Warning".
- **Middle button.** Browsers send `auxclick` for it and not `click`, so the test sends that.

### Needs the API

`projectFindings` in `apps/api/src/services/scriptProposals/reviewFindings.ts` (line 19) sends a severity that it does not know as `info`. The web cannot tell such a finding from an informational one, so for severities point 7 takes effect only when the server sends the value as it is. Recommendation: send it unchanged.

### Checks of round 2

| check | result |
|---|---|
| tests of `components/scripts` (65 files), `patches` (58), `ai` (54), `approvals` (20), `src/lib/__tests__` (61), `src/lib/i18n` (24), `src/locales` (32), and `flows` (51) because of point 8 | 365 of 365 files ran: 6984 passed, 1 todo, 8 failed. All 8 were `scriptProposalKeys.test.ts`, which did not know the new text. Fixed there; then `src/locales` (32 files, 769 tests) and `src/lib/i18n` (24 files, 374 tests) ran again: all passed |
| types and lint: `pnpm pre-pr` after the last change | 67 passed, 0 failed, 0 skipped (contracts, lint, typecheck, `astro check`) |
| docs | read again: the page on patches already names both rights of point 5 and stays right |

Seen red first: point 1 (3 tests), 2 (2), 3 (2), 4 (3), 5 (1), 6 (8), 7 (2), 8 (1). Not seen red: the test for the link clicked during a copy, which was written after its fix.

Not verified: nothing was looked at in a browser, no Playwright spec was run, and `components/shared`, `components/software` and the other tests that read the source from disk did not run again. No second reviewer ran.

### To look at in a browser, in addition

14. `/scripts/<id>` on a slow connection: change the text, press Save, click Execution History: the question opens, then closes by itself, and the history opens. The same with text typed after Save: the question stays.
15. The same page: change the text, click "Scripts", Discard, and stop the loading with Back: the page asks again before it is left.
16. `/patches#held-versions` with a version held for one organization: hide every column that can be hidden. At 390, 1024 and 1280 px the sentence wraps in the cell of the package and pushes nothing sideways.
17. `/patches`, Held versions, Jobs and Missing apps with a search or a second page: a click on the open tab changes nothing, and a reload shows the same.

### Corrected pull request text

It replaces the text above. Title: `fix(web): finish the script, flow and patch pages`

````markdown
## Summary

- Script and flow lists and records name the organization and link to it; flow and script pages no longer show names from the code, fixed English or the browser's error text.
- The page of a script proposal and its approval card are built from the same parts, so a person who decides reads the same facts in the same words. A risk, recommendation or severity that the web does not know is shown as it was sent, as a warning. Each still sends one request.
- The links of the script editor ask about unsaved edits in the page. Once the edits are saved the question closes and the link is followed; when a departure does not happen, the edits are guarded again. The side menu, Back and closing the tab keep the browser's question.
- The patch and software pages use the shared page header and tabs; a click on the open tab keeps the address of its list. Held versions are a shared list with search, order, pages, an address of their own and cards on a phone. A row always says the version and the one organization it is held for. Hold and Release are offered to a person with `devices:execute` and the right for partner-wide settings. The requests are pinned by tests and did not change.
- A refused test run says how the device was judged.

## Linked Issues

Refs #14970, #14968, #14905

Still open, and why: the runs of one script and the page of a proposal cannot name the organization until the server sends it; the server sends an unknown severity of a finding as `info`; explanations of dangerous patterns come in English from `packages/shared`; four pages of `components/software` still draw their own heading.

## Merge Danger

**Door:** two-way

**Blast radius:** script, flow, patch and software pages, and the approval card of a script proposal

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 365 of 365 files of `components/{scripts,flows,patches,ai,approvals}`, `lib/__tests__`, `lib/i18n` and `locales` ran after the last code change; 8 tests of one locale file failed there for a text missing in its list, and pass since it was added. Before the last round: `components/software` (105 files), `components/shared` (124 files) and every test that reads the source from disk; one test of a page that this branch does not change ran out of time under load and passes alone.
- [x] Added new tests: organization names, words in German, both views of a proposal, leaving the editor and a save that ends meanwhile, the list of held versions, its requests and its rows after a write, refused test runs
- [ ] Manual testing
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped (contracts, lint, typecheck, `astro check`)

Not verified:

- no page was looked at in a browser
- `patch-held-versions.spec.ts` and `dashboard-clickthrough.spec.ts` were adapted to the new controls, not run
- integration and API suites are left to CI

Review run: in-session reviewer subagent (six findings, all fixed), then an independent review (eight points; one part of one needs the API)

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Pages and lists: no new page. Held versions is a list page on `ObjectList`, `SearchBox` and `PageHeader`; the patch and software pages use `OverflowTabs`; the editor asks with `ConfirmDialog`. Hand-written tables: one less. Tab strips: two less. Overlays, search boxes and formatters: none added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburhkQZnrHrb5BxSscA
````
