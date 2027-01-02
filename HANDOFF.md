# Privileged access: what a person decides by is in view

Branch: `fix/privileged-access-in-view`, from `origin/fix/shared-parts-joined-59`. No pull request is open.

**Two lines in files of others must go in with this branch** (see "Lines for files of others"). Until then three checks are red: two tests of `approvalsPageNames.test.ts`, and `/pam#requests` in the narrow-windows check (the last is read from its code, not run).

| Point | Result |
|---|---|
| 1. The status is out of view beside long names | Fixed now. Overview and Audit name the organization under the device; the cells of the device and the user have a limit in all three tabs |
| 2. Phone: the four tabs hide what one decides by | Fixed now. Cards through `ResponsiveTable` on all four tabs, with the same buttons |
| 3. The target of an AI request is a raw name | Fixed now. `W/pam/requestTarget.ts`, with the names of Action approvals |
| 4. Respond cuts the path | Was fixed already in Respond (`PamRespondModal.tsx`, `wrap-anywhere font-medium`, no tooltip; commit `0e1cc1bf1f`). Fixed now in Revoke, where a path without spaces ran 338 px out of the window at 360 px |
| 5. Three German texts | Fixed now (four places) |
| 6. "Action intent: executed" beside "Failed" | Told below, nothing changed |

## Point 6: where the two come from

They are two fields of one audit entry. The words come from its `action`, `action_intent.executed` ("Action intent" from `admin:audit.resourceTypes`, "executed" from `admin:audit.actionWords`, put together in `L/lib/auditActionRule.ts`). "Failed" comes from its `result`, `failure`, drawn by `AuditResultChip`. The server writes this pair on purpose when an approved action was released and did not succeed: `auditReleaseFailure` in `A/jobs/intentReleaseWorker.ts`, the reaper of lost executions in `A/jobs/intentExpiryReaper.ts`, and `A/services/aiAgentSdk.ts` when the tool ran but its end could not be recorded. So "executed" means "the attempt is over", not "it worked". In the third case the tool did run although the entry says "Failed".

## Deviations

- **Point 3, the exported file:** its `target` column keeps the key of the tool and the two English words (`plainRequestTarget`). Its other columns (status, flow) are plain values in every language too.
- **Point 3, how the tool is named:** through `approvalToolName`, the part of Action approvals that calls `catalogToolLabel`. A tool without a name there then gets readable words and is not reported as a missing text. "AI tool action" uses the text that the flow already has; only "Elevation" is a new key (`pamWords.elevation`).
- **Point 3, the search of Requests** finds a tool by its name and still by its key.
- **Point 1, the user** wraps within its limit and is not cut. With `DOMAIN\name` a cut hides the end, which is what tells two people apart.
- **Point 1, Rules:** the table of the rules still has its organization column and scrolls sideways at 1280 px. The point names three tabs only.
- **Point 2, test ids:** the parts of a card start with `pam-card-`, the cards are `pam-active-card-`, `pam-request-card-`, `pam-audit-card-` and `pam-rule-card-`. The ids of the table did not change.
- **Tests:** each row is now in the page twice, so eight test files call the new `W/pam/desktopTestKit.ts`, which hides the cards as a desktop window does.
- **"Recent decisions" of the Overview** is a list, not a table, and still cuts names. Nothing is decided there.
- `PamAuditTab.tsx`: the table kept its indentation, to keep the difference small for the person who changes it now.

## Measured (browser, made-up answers, computer name of 49 letters, organization name of 69)

Position of the status in px. The view ends at 1256, or at about 1158 where the buttons stand.

| Width | Overview | Requests | Audit |
|---|---|---|---|
| 1280 before | 1774–1848, out | 997–1061, in | 1723–1787, out |
| 1280 after | 985–1058, in | 892–956, in | 1006–1070, in |
| 360 before | 1510–1584, out | 733–797, out | 1459–1523, out |
| 360 after (card) | 253–327, in | 263–327, in | 263–327, in |

In German at 1280 px: 970–1051, 902–986 and 984–1069, all in view.

**1024 px:** the device with its organization, the user and the target are in view on all three tabs, in English and in German. The status is in view on Audit (in German partly); on Overview and Requests it is under the buttons or behind them until one scrolls sideways.

**768 px:** the device, its organization and the user are in view. The target is in view on Audit and partly under the buttons on Overview and Requests. Point 1 asks nothing for this width.

The page itself never scrolls sideways at any of the four widths.

## Checks

All on the last commit, `4640a1ae43`.

- **Web tests: 426 files of 426 ran; 425 passed, 1 failed** (9,095 tests passed, 2 failed, 1 is a `todo`). They are all tests of `W/pam` and `L/locales`, every web test that reads the source from disk, and the tests of everything that imports the changed parts. This is not the whole web suite.
- **The two red tests** are in `L/locales/approvalsPageNames.test.ts`. They ask that `aiOperator.json` names the tab as `security.json` does, and turn green with the two lines below. That they turn green was not run, as the file is not mine.
- An earlier run of the same files, while files still changed, had one more failure: a test of `MonitorsListPage.filterBar.test.tsx` took longer than 5 seconds. It passed when run again with fewer files, and in the last full run.
- **`pnpm pre-pr`: 81 passed, 1 failed.** It holds `npx astro check` of `apps/web`, which passed. The failure was the Go linter, which did not find the header `pcap.h`; this branch changes no Go file. With the header installed, the same linter command alone reports 0 issues. The whole of `pre-pr` was not run a second time.
- **Not run:** the API tests (nothing changed there) and the narrow-windows check, which needs the built web app.
- One reviewer read the finished difference, one round: no blocking defect. Two findings were fixed (the cut user name, a missing test for a person who may not change rules), the others are in the decisions and lines below.

## Seen red

- Point 5: 4 of 4 new tests, with the old words.
- Point 3: 7 of 9 new tests (the raw key, "Elevation", "AI tool action"). The other two guard what must stay: the exported file, and no report of a missing text.
- Point 1: both new tests, no link to the organization in the cell of the device. The widths are classes, so they were measured.
- Point 2: 8 of 8 new tests, no card. A ninth, for a person who may not change rules, was added after the review and seen red with the check taken out.
- Point 4: a class, so measured: 338 px too wide before, 0 after.

## To look at in a browser

1. `/pam#requests` at 360 px, all organizations, one pending request with a long path and one from AI: cards; Respond opens the window for that request; after the answer the focus is on the next card.
2. `/pam#rules` at 360 px, a rule whose auto-approve is suspended: the switch, Re-approve, Edit and Delete work on the card.
3. `/pam` and `/pam#audit` at 1280 px with a long computer name and a long organization name: the status is in view.
4. `/pam#audit` at 360 px with a screen reader: each row is read once.
5. `/pam#requests` in German with a request for `manage_services`: "Dienste verwalten" in the list, in Respond and in Revoke.
6. Revoke at 360 px for a program whose path has no spaces: the whole path is in the window.

## Decisions for the owner

1. **Two AI tools can have the same name in some languages** (`get_backup_health` and `get_backup_status` in five). Recommendation: give them different names in the `settings` language files; that helps Action approvals too.
2. **"Werkzeuge filtern…" stands beside "Tool" on the same German page.** It is as decided. Recommendation: "Tools filtern…" in a later change, as the page says "Tool" everywhere else.
3. **The organization column of Rules.** Recommendation: put it under the name of the rule in a later change.

## Lines for files of others

`L/locales/de-DE/aiOperator.json`, `credential`, needed by point 5:

```
"reveal": "In „KI-Governance, Genehmigungen“ anzeigen",
"revealNeedsFeedAccess": "Nur Sie können es in „KI-Governance, Genehmigungen“ anzeigen, aber Ihre Rolle kann diese Seite nicht öffnen. Bitten Sie einen Administrator um Zugriff auf das KI-Sitzungsprotokoll."
```

`e2e-tests/narrow-windows/pages.ts`, about line 85, needed by point 3:

```
...pages(['harbour-setup.exe', 'Manage services'], '/pam#requests'),
```

`W/pam/PamRuleModal.tsx`, about line 913 (not urgent): it still shows `s.toolName` raw. The sample row has no `flowType`, so `requestTarget` does not fit; the name can be used directly:

```
import { approvalToolName } from '../approvals/approvalToolName';
import { i18n } from '@/lib/i18n';
{s.targetExecutablePath ?? (s.toolName ? approvalToolName(t, i18n, { tool: s.toolName, members: [] }) : '—')}
```

`D/features/pam.mdx`, about line 77, at the end of the first paragraph on the Requests tab:

```
A request from Breeze AI names the tool in words, as **Action approvals** does; the search finds it by that name and by its key. On a phone each request is a card with the same buttons.
```

## Release note

Privileged access now shows what you decide by at every width. On a phone each elevation, request, rule and audit entry is a card with the device, organization, user, target, time and status. On a laptop a long computer or organization name no longer pushes the status out of view. Requests from Breeze AI name the tool in your language.

## Pull request text

**fix(web): privileged access keeps what a person decides by in view**

Refs #14905

- Overview and Audit name the organization under the device, as Requests does, and the device and the user have a limited width. The status is in view at 1280 px beside a computer name of 49 letters.
- Overview, Requests, Rules and Audit draw cards on a phone, through `ResponsiveTable`, with the same buttons and the same rule for the focus.
- The target of a request from AI is the name of the tool that Action approvals uses, in the language of the person. The exported file keeps its plain values. `requestTarget` has a file of its own.
- The window that revokes an elevation wraps a long path.
- Four German texts of AI governance, the user risk page and the audit baselines are corrected.

Tests: cards against rows on all four tabs, the focus after an answer from a card, a person with fewer permissions, the target in German on every surface. Widths were measured in a browser at 360, 768, 1024 and 1280 px.
