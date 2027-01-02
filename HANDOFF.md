# Handoff: alerts, suggested fixes, conversions and patch approval for readers

Branch `fix/alerts-and-fixes-for-readers`, from `origin/fix/shared-parts-joined-39`. No pull request is open.

**Before it can be merged:** two test files of others fail until they get one line each (see "Lines for files of others"). 11 tests, no fault in the page.

| Point | State | What it is now |
|---|---|---|
| 8. Votes on AI verdicts | fixed now | `/alerts/[id]`, the alert panel and the record header show the thumbs only with `ai_agents:read`. `AlertsPage` was right already (its buttons ask `can(...)`) and is unchanged. |
| 8. Suggested fixes | fixed now | Accept, Edit, Deny, Execute, Request approval, the outcome votes and Done ask for `scripts:execute`. Run and Request approval of a built-in action ask for `devices:execute` as well. Drafting a script asks for `scripts:write`. Keeping reviewed steps asks for `scripts:write` and all organizations. Research and its retry ask for `ai_sessions:use`. Without `devices:read` the panel is not there. |
| 8. Anomalies of a device | left | They belong to others, as the brief says. |
| 5. "Create monitor" in a policy | fixed now | Only with `alerts:write`. On a policy for all organizations, only for a person who has all of them: otherwise the server saves the monitor but does not attach it. |
| 5. The three conversion parts | fixed now | Convert, Retire, Undo and Convert everything only with `alerts:write`, and Convert everything only with all organizations as well. What waits for conversion, and the ledger, stay readable. |
| 5. The monitor editor | left | It belongs to others. |
| 17. Patch approval | fixed now | For people of one organization, Approve and Decline are off. The partner-level sentence is the reason of the button and stands above the list. Nobody gets the question first any more. |
| 10. Patch compliance export | fixed now | Off with the reason. It asks for `reports:export`, and for `reports:read`, which the state of the report asks for. |
| 10. "Export logs" on `/audit` | fixed now | Off with the reason without `audit:export`. |
| 10. Reports | left | They belong to others. |

## Deviations

- **Seven commits, not four.** Each point has one commit. Points 8, 5 and 10 each have a second, small one from the review. The branch was pushed already, so I did not rewrite it.
- **Generate** in the suggestions panel stays for everyone who sees the panel: its route asks only for `devices:read`.
- **Edit** of a built-in action with a requested approval stays with `scripts:execute`. Only a change of its risk or parameters also takes `devices:execute`; a change of its text does not.
- **Choose devices to patch** stays for people of one organization who have `devices:execute`. It is not an approval.
- **Tests that I changed because the page now behaves differently:** three cases in the `PatchesPage` tests. One expected the question and then the error; it now expects the button off and the sentence above the list. The other two look for the new reason, or find the dialog's own notice, because the sentence is now on the page twice.
- **Tests that only got a permission or sign-in mock:** the older tests of the conversion parts, of the Monitors tab (with `legacyTabs.freeze.test.tsx`, which renders nothing else) and of the suggestions panel.
- **Two new texts in all 8 languages:** `audit.auditLogViewer.exportNoPermission` and `patchComplianceView.export.noPermission`, with the words that the reports use already.

## Checks

| Check | Result |
|---|---|
| Changed folders, `configurationPolicies`, `monitors`, `AnomalyEpisodeCard`, and the 226 web test files that read the source from disk | 585 of 585 files ran: 583 passed, 2 failed. 10907 tests passed, 11 failed, 1 todo. All 11 are in the two files of others below. |
| The two files of others, with their line put in for a moment | passed; the lines are not on the branch. This ran before the review fixes, which do not touch what these files render. |
| `npx astro check` | 7179 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 77 passed, 1 failed, 0 skipped. The failed one was `golangci-lint`: the system header `pcap.h` was missing. It runs because of agent files that the base branch already changes; this branch changes no Go. With the header installed, the same lint command found 0 issues. The whole of `pre-pr` was not run a second time. |
| API, contract and integration tests | not run: no route, service or table changed |
| The pages in a browser | not done |

One reviewer read the whole difference, one round. It had five findings: three are fixed, one was the test mock in `legacyTabs.freeze.test.tsx`, one is in a file of others (below).

## What was seen red

- **Before the fixes:** 7 files, 19 of 44 tests failed, because the buttons were there, were not off, or had no reason. One of the 19 was an existing export test that I had changed wrongly; I put it back.
- **Before the review fixes:** 3 of 24 failed: the run button of a built-in action without `devices:execute`, "Create monitor" on a policy for all organizations, and the compliance export without `reports:read`.

## To look at in a browser

1. Partner Viewer, an alert with an AI verdict and suggested fixes, `/alerts/[id]` and the panel in the list: no thumbs without `ai_agents:read`, the suggestions readable without buttons, no empty row where the buttons were.
2. Partner Technician, the same alert, with one suggestion of each kind (script, built-in action, script draft, manual steps): the run buttons are there, "Draft script" is not.
3. A custom role with `scripts:execute` and no `devices:execute`, a built-in suggestion that is accepted: no run button and no Request approval.
4. Partner Technician, a policy that still has old alert rules, its Monitors tab: no "Create monitor", no Convert, Retire or Undo; the lists stay.
5. A person with `alerts:write`, the same policy: everything as before. Then a policy for all organizations, by a person with only some of them: no "Create monitor".
6. Org Admin, `/patches`, tab Patches, at least two patches: the sentence above the list once, Approve and Decline off with the same reason, by mouse, by keyboard and with a screen reader.
7. Partner Viewer, `/patches#compliance`, one organization chosen: Export off, the reason under it. Also at phone width.
8. Org Admin, `/audit`: "Export logs" off, the reason under it, no second note. Also at phone width.
9. Any of these pages with a slow network: no button appears and goes away again, and no reason flashes.

## Decisions for the owner

1. **May people without `devices:execute` still press Generate?** The route allows everyone with `devices:read`. Recommendation: leave it; the page now says what the server says.
2. **Should the shipped Org Admin have `audit:export`?** The button is now off for them. Recommendation: decide it with the other rights of decision 3; the page follows by itself.

## Lines for files of others

**`apps/web/src/components/devices/AnomalyEpisodeCard.test.tsx`** and **`apps/web/src/components/monitors/NetworkCheckConversionBanner.test.tsx`** (needed: 1 and 10 tests fail without it). Before `vi.mock('../shared/Toast', …)`:

```ts
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
```

**`apps/web/src/components/monitors/NetworkCheckConversionBanner.tsx`**: Retire and Convert are offered without `alerts:write`, which both routes ask for. Not tested. Review stays.

```tsx
import { usePermissions } from '@/lib/permissions';
// first lines of the component
const mayConvert = usePermissions().can('alerts', 'write');
// around the button network-check-retire-…
{mayConvert && <button type="button" data-testid={`network-check-retire-${item.sourceId}`} …>…</button>}
// around the button network-check-conversion-confirm
{mayConvert && <button type="button" data-testid="network-check-conversion-confirm" …>…</button>}
```

**Documentation**, in `apps/docs/src/content/docs/features/`:

- `ml-insights.mdx`, after the steps of "Acting on a suggestion": "You see only the buttons that your role allows. Accepting, editing, denying and running a suggestion need `scripts:execute`, and running a built-in action also needs `devices:execute`. Drafting a script needs `scripts:write`. Research needs `ai_sessions:use`."
- `ai-agents.mdx`, after "Thumbs-up and thumbs-down buttons on a verdict record whether it was useful.": "They are shown to people with `ai_agents:read`."
- `patch-management.mdx`, "Reviewing and Approving Patches", after the first paragraph: "People of one organization see the patches, but Approve and Decline are off for them: approvals are managed at the partner level."
- `patch-management.mdx`, at "Requesting and downloading a report needs `reports:export`.": add "Checking its status needs `reports:read`. Without both, **Export** is off and says so."

## Release note

Alerts, suggested fixes, monitor conversions and patch approval no longer offer buttons that your role cannot use. On the Patches page, people of one organization now see before they start that approvals are managed by the partner. The exports of patch compliance and of the audit log are off, with the reason, when your role lacks the permission.

## Pull request text

**fix(web): alerts, suggested fixes, conversions and patch approval offer only what the role allows**

Refs #14905

People with fewer permissions were offered buttons that the server then refused, often only after a confirmation. The server was right each time; this changes only the web pages.

- **Alerts:** the thumbs on an AI verdict need `ai_agents:read`.
- **Suggested fixes:** each button asks for the permission of its route. That is `scripts:execute` for most, with `devices:execute` for a built-in action, `scripts:write` for drafts and `ai_sessions:use` for research.
- **Monitors:** "Create monitor" in a policy and the conversion buttons need `alerts:write`. The lists of what waits for conversion stay readable.
- **Patch approval:** for people of one organization, Approve and Decline are off. The reason is on the button and above the list.
- **Exports:** patch compliance and the audit log are off with the reason when the export permission is missing.

While the permissions are still loading, no button appears and goes away again, and no reason is shown. People who have the permission see what they saw before.

Tests: each point has a test with a person who has the permission and one who does not. The tests of the changed folders and those that read the source ran, as did `astro check` and `pnpm pre-pr`. The pages were not looked at in a browser.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEc1r9nAWME2dtxpN9
