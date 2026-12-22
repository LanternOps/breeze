# Handoff: the flow record uses the shared record layout (#14900, wave C2b)

PR: #15042, https://github.com/LanternOps/breeze/pull/15042 (open, not merged; the issue is left open)
Branch: `feature/14884-shared-ui-parts/wave-14900`, tip `367d38454c`, up to date with `main` at the last push.
Premise: held. `components/shared/record/` with `recordAction` and `RecordState` is on `main`.

## Release note

On a flow, Disable and Delete draft moved into More actions.

(The plan's line says only Delete. Disable moved too: the layout keeps one primary action in view.)

## Links to the page and their test

Test: block `links to the record` in `apps/web/src/components/flows/FlowDetailPage.record.test.tsx`.

| Link | Written in | Opens |
|---|---|---|
| `/flows/<id>` | `FlowsPage`, `flowListActions`, `FlowDraftCard`, `FlowRunPage`, `FlowEditorPage`, `AutomationList`, `ConversionPanel`, `AutomationEditPage`; API `services/flows/notices.ts`, `services/aiToolsFlows.ts` | Overview |
| `#overview` | the page's own tab | Overview |
| `#runs` | `FlowRunPage` | Runs |
| `#webhook` | `FlowEditorPage`, `flowListActions` | Webhook; Overview when the flow has none |
| `#step-<id>` | `FlowStepList`, `FlowIssuesPanel` | Overview with the step selected, hash kept |

## What a user notices

- Breadcrumbs in place of "Back to flows"; the browser tab is named after the flow.
- The organization's name with a link, a coloured status pill, a labelled slug, a limited page width.
- Disable and Delete draft are under More actions. Edit and Enable or Run now stay in view.
- A loading skeleton; separate states for no access, not found and error, with the server's reason and Retry when it can help.
- A failed refresh keeps the flow on screen with a notice; before, an error took its place.
- `#webhook` on a flow without a webhook is rewritten to `#overview`.
- When another organization is selected than the flow's own, the header says so.

## Lost or moved

- Moved: Disable and Delete draft (More actions), the back link (breadcrumb).
- Lost: test ids `flow-back` and `flow-tabs`. The shared parts have no place for them; nothing in the repository uses them.
- `deleteButton()` in the end-to-end page object now needs More opened first. No spec calls it; not changed.
- No question, permission condition or tab was lost.

## What the shared layout lacks (not changed here)

- The header wraps each banner in an element with `display: contents`, so its spacing between banners has no effect and stacked banners touch. The page passes one node that holds all its banners. Other record pages with two banners will meet the same.
- No way to give the breadcrumb link or the tab strip an own test id.

## Review

Review run: in-session reviewer subagent. No important defect, four nits. Fixed: the server's message and timeout code were lost on a failed read; a notice was drawn anew when a banner above it went away; tests were missing for another flow opening in the same page and for a 401 on the read. Kept: the two lost test ids.
A `@strix-security review` comment was posted after the last push. Its result was not awaited.

## Checks

| Check | Result |
|---|---|
| web `src/components/flows` | 32 files, 554 passed |
| web `src/lib/__tests__ src/locales src/lib/i18n` | 98 files, 1799 passed, 1 todo (before the last two fixes) |
| web flows + `EntityLink` + `shared/record` | 42 files, 687 passed (before the last two fixes) |
| API `npx vitest run contract` | 284 files, 9464 passed, 3 skipped |
| `pnpm pre-pr` on the tip | 57 passed, 0 failed, 0 skipped, with the web typecheck |
| Chromium, stubbed API, 1280 and 375 px | 10 cases, no page error, no horizontal overflow |

The API typecheck did not run: `pre-pr` checks only changed packages and no API file changed.

Seen in Chromium: at 1280 px the actions stand right of the title, at 375 px on their own line; Delete draft is red in the menu; the delete question, not found, no access and error with Retry are drawn; `#step-notify`, `#webhook` and `#runs` stay in the address. The first shots showed the banners touching; they are spaced now.

Seen red first: 22 of 137 tests over the page's two files, `EntityLink` and both guards before the move, while the page's existing tests passed on the old page. Later one existing locale guard (keys without their namespace), the banner-identity test and the failed-read test, each before its fix. Taking away the page's `key` fails the next-flow test.

Refused calls: none.

## Not verified

- A real API or stack; `flows-editor.spec.ts` end to end.
- That the selected step scrolls into view in a browser (it was below the fold in the shots).
- The whole web and API unit suites and the integration suites: left to CI. CI results were not awaited.

## Decisions for the owner

1. **Edit stays in view beside the primary action.** The spec would put it under More, but an existing assertion needs it in the actions area, and the brief keeps assertions unchanged. Moving it means changing one assertion.
2. **The registry's `delete_draft` dialog is not used**, against the layout author's note. The list's delete goes through the bulk endpoint with another question, and its Disable sends without one. The page keeps its own dialogs, the version check and the "has history" explanation.
3. **The side column of facts (spec 3.5) is not in this change**; the facts stand in the header.
4. `docs/testing/ui-coherence/automations/flows-id.md` and the count of record pages in `docs/agents/ui-coherence.md` were not updated: outside this wave's files.
