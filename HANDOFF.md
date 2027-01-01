# Handoff: typed text is never lost (agreements, people, tool sources, messages)

Branch `fix/typed-work-agreements-windows`, from `fix/shared-parts-joined-16` at `2735144796`. No pull request was opened: the brief says so. The text for it is below.

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | /agreements/signed | S13 Send for signature, Record signed agreement: text lost | fixed | Cancel, Escape and a click beside ask. The Cancel of the void window skipped the question too: fixed. |
| 2 | contract record, agreements | S13 | fixed | Same two windows, mounted through `SignedAgreementsPage.tsx`. Read in code, not opened on this page. |
| 3 | organization record, billing tab | S13 | fixed | Same component (`OrgBillingTab.tsx:6`). Read in code, not opened on this page. |
| 4 | /agreements/templates | S13 Cancel in the create window skips the question | fixed | Escape and the click beside asked before. |
| 5 | /agreements/templates/[id] | S13 details window: text lost | fixed | |
| 6 | /agreements/templates/[id] | S14 buttons for a read-only role | fixed | A page to read: text, its version and status, preview. No write control. |
| 7 | /agreements/templates | S14 same check as the list | fixed | One check for both: `useMayWriteTemplate.ts`. |
| 8 | ticket, requester block | T18 Offboard, Onboard a person: text lost | fixed | See row 20 for the permission. |
| 9 | organization record, contacts | T18 Offboard, Onboard a person: text lost | fixed | See row 20 for the permission. |
| 10 | /operator, recipe library | T18 `StartRecipeForm.tsx`: text lost on Close | fixed | Starting another recipe over a filled form still replaces it: open, see "Lines to add" 1. |
| 11 | /admin/ai-models | T18 AI model prices: text lost | fixed | |
| 12 | /admin/patch-advisories | T18 Withdraw advisory: text lost | fixed | |
| 13 | /admin/preview-features | T18 preview feature reason: text lost | fixed | Switch on and switch off share the window. |
| 14 | /settings/tool-sources | T18 new tool source: text lost | fixed | The edit window of a row too. |
| 15 | /settings/tool-sources/[id] | T18 edit window stayed on a click beside, not on Escape | fixed | All ways ask now. The tool test window too. |
| 16 | every page with "Send message" | W24 typed text lost | fixed | One dialog: devices, organization and site records, start chat. |
| 17 | every page with "Send message" | W24 no lead to the history after sending | fixed | "Open message history" opens /endpoint-messages, only with `endpoint_messages:read`. |
| 18 | /endpoint-messages | W24 failures shown as codes | fixed | The per-device table and the refusals of resend and retract. |
| 19 | /endpoint-messages | W24 organization not named | fixed | With all organizations in view and more than one organization. |
| 20 | /operator, recipe library | T-short 10 read-only person can fill in the form | fixed | Not on tickets and contacts: see "Left open". |
| 21 | device, "delegate to operator" | T-short 10 `DelegateToOperatorButton.tsx:131` | was fixed already | Line 131 hides the button. |

## Closed or open

- **S13: closed.**
- **S14: closed.**
- **T18: open.** The windows are done. In the recipe library, pressing the start button of another card still replaces a half-filled form without a question, because that happens in `RecipeLibrary.tsx`, which was not mine.
- **W24: closed.**
- **T-short 10: closed** for the recipe library, which is what it names. The same gap stands on tickets and contacts (next section).

## Left open: "Offboard/Onboard a person" on tickets and contacts

Both buttons are still offered to somebody without `ai_agents:write` or `organizations:write`. That person can fill in the form and is refused on start.

I had the check in both launchers and **took it out again**. With it, five tests in `components/tickets/TicketWorkbench.test.tsx` fail, because the technician of that fixture has no `ai_agents:write`. That file was not mine to change. The failures are the fixture's, not the check's. To close it, see "Lines to add" 2.

## Lines to add in files that were not mine

1. `components/aiOperator/RecipeLibrary.tsx`, `select` (about line 30): keep the state that `StartRecipeForm` reports through its `onUnsaved` prop, and pass a change to another recipe through `useDiscardGuard`. `OperatorWorkspace.tsx:76` renders the form and has to hand the prop on.
2. `components/tickets/TicketWorkbench.test.tsx:16`: add `{ resource: 'ai_agents', action: 'write' }` to `TECHNICIAN`. Then in `OffboardPersonLauncher.tsx` and `OnboardPersonLauncher.tsx`:
   - `const mayStart = useMayStartIdentityRecipe();`
   - `if (!gate.loaded || !gate.enabled || !mayStart || library.status !== 'ready') return null;`
   - and drop `&& props.launch.kind === 'library'` in the default export of `StartRecipeForm.tsx`.

## What to look at in a browser

Nothing was opened in a browser. In each window: type, then try Cancel, X where there is one, Escape and a click beside it; then open it again, type nothing, and close it.

1. /agreements/signed, Send for signature and Record signed agreement. Needs a published template and an organization with a contact.
2. /agreements/templates/[id] as a role with `agreements:read` only. Needs one template whose newest text is a draft, one archived, one with only an uploaded PDF.
3. A ticket with a requester, and an organization's contacts: Offboard and Onboard a person. Needs the operator feature on and a helpdesk agent.
4. /operator, recipe library, as somebody with `ai_agents:read` only: no start button, no button to allow tools.
5. /admin/ai-models, /admin/patch-advisories (an active advisory), /admin/preview-features, as a platform administrator.
6. /settings/tool-sources: new, edit from the row, edit and tool test on the record. Needs a source with a tier 1 tool.
7. Send message to two devices, one with an old agent; then "Open message history".
8. /endpoint-messages with all organizations in view and messages of two organizations; then with one organization.

For the orchestrator: steps 2, 7 and 8 at 390, 1024 and 1280 px. Step 2 is a changed page, 7 has one more button in the footer, and 8 has one more line per row and the organization in the head of the message.

## Decisions for the owner

1. **Ticket and contact buttons.** Recommend closing it with "Lines to add" 2. It is small, and the same rule already holds in the library.
2. **Changed choices count as typed text**, such as a severity or an expiry. Values that came filled in do not count, and a choice that was taken back does not ask. Recommend keeping it.
3. **The library asks for both permissions.** Starting an identity recipe needs `ai_agents:write` and `organizations:write`, so a person with only the first is not offered it. Recommend keeping it: the route asks for both.
4. **A reader sees the newest written text, also when it is a draft**, with its status beside it. Recommend keeping it. The alternative is to show the published text first.
5. **Archived template for a reader:** only the status beside the name says so. The notice is hidden because it speaks of restoring.

## Release note

Windows for agreements, onboarding and offboarding, tool sources, AI model prices, patch advisories, preview features and messages now ask before typed text is discarded. A sent message links to the message history, which names the organization and explains failures in words; people who may only read agreement templates see the text without buttons they cannot use.

## Pull request text

Typed text is never lost: agreements, people, tool sources, messages

````markdown
## Summary

- Windows that hold typed text ask before it is discarded, in the same way for Cancel, X, Escape and a click beside the window, and only when something was entered: Send for signature, Record signed agreement, agreement template (create, details), void a request, Offboard and Onboard a person, AI model prices, Withdraw advisory, preview feature reason, new and edit tool source, tool test, Send message. All use `useDiscardGuard` with its standard question.
- An agreement template is a page to read for a role without `agreements:write`: the text, its version and status, and the preview.
- The recipe library offers the start of an identity recipe, and the button that allows missing tools, to people whose role allows it.
- After sending, a message leads to the message history. The history names the organization when more than one is in view and says failures in words.

## Linked Issues

Refs #14905

Two parts remain: starting another recipe in the library over a half-filled form, and the permission check of the Offboard and Onboard buttons on tickets and contacts.

## Merge Danger

**Door:** two-way

**Blast radius:** the windows and pages named above, web only

## Type of Change

- [x] Bug fix

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the whole suite was left to CI
- [x] Added new tests
- [ ] Manual testing (describe below)

Evidence:

- The changed folders and the ticket, contact and start-chat tests that mount them: 88 files, 1992 tests passed, on the last code.
- The changed folders, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads source from disk: 433 files. All passed before the last review fixes, apart from one new test that was written ahead of its fix.
- `src/components/shared`, `src/lib/__tests__` and every web test that reads source from disk, again on the last code: 350 files, 6684 tests passed, 1 todo.
- ESLint over the changed files: no finding.
- `astro check`: 0 errors, 0 warnings
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped

New tests were seen failing first.

Not verified:

- Nothing was opened in a browser, so the layout at 390, 1024 and 1280 px was not looked at.
- No Playwright test was run. No test id of a changed control was renamed.
- The whole web suite and the API suites were not run. Nothing outside `apps/web` changed.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: no new page. The agreement template editor is a record page and has a reading state now. Shared parts: `Dialog`, `Drawer`, `ConfirmDialog`, `useDiscardGuard`, `StatusPill`, `OrgName`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

No setting is added or moved.

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjKdHJVfN6QitCRUfK
````

## What was asked and where it stands

Every point was read on the base first. All were still there except `DelegateToOperatorButton.tsx:131`. Fixed and pushed, apart from the two parts under "Left open" and T18. PR number: none, the brief says to open none.

## Deviations

- `components/aiOperator/OperatorWorkspace.test.tsx` and `RecipeLibrary.test.tsx` are not on the list of files. Only their sign-in mock was extended: the cards they render read permissions now.
- More windows than the findings name, all in my folders: void a request (Cancel), template details, tool test, edit from the tool source list.
- A test in `ToolSourcesPage.test.tsx` left `window.location` replaced for the tests after it. It restores it now.
- `ToolSourceDetail.test.tsx`: the test that a click beside the edit window does nothing became a test that it asks.
- The branch keeps its step commits, whose subjects begin with "WIP:". Squash them on merge.
- `fix/shared-parts-joined-16` moved on by one commit (`868af30a10`, a test). Not merged; it touches no file of this branch and merges without a conflict.

## What the next waves must know

- A form in a window of its own reports `{ dirty, busy }` through `onUnsaved`, and the window asks: `StartRecipeDialog`, `ToolSourceDialog`. Without `onUnsaved` the recipe form asks itself.
- `useMayWriteTemplate` is the one check for changing an agreement template. `useMayStartIdentityRecipe` is the one for starting an identity recipe.
- `useMessageErrorText` turns a message error code into words. A new code needs a key under `endpointMessages.errors` in `devices.json`; until then the history says that the device could not show the message.
- The web app does not know before a request whether a person is limited to some sites. Such a person can still press a button and get the refusal, now in words for retract.

## Review

Review run: in-session reviewer subagent. Seven findings, no critical one. Fixed:

- The button to allow tools was offered for an agent of all organizations to somebody who does not manage those.
- The reading page did not say that its text may be a draft.
- AI model prices asked after a box was unticked and ticked again.
- Cancel of the tool source form did nothing while saving; it is disabled then.
- A link to the preview of a template without a text showed an empty preview to a reader.

Not fixed, because they need files that were not mine: the two parts left open above. It also named missing tests for "stays while the request runs". Added for the tool source and Withdraw advisory, next to the one for Send message. Record signed agreement, AI model prices, tool test and the recipe forms have none. The review saw the code before these fixes; there was no second review.

## Checks

| check | result |
|---|---|
| Changed folders, `TicketWorkbench*`, `TicketRequesterBlock`, `ContactsCard*`, start chat (last code) | 88 files, 1992 tests passed |
| Changed folders, shared, `lib/__tests__`, i18n, locales, all tests that read source from disk | 433 of 433 files before the last review fixes: 8363 tests passed, 1 todo, 1 failed. The failure is a new test that was written ahead of its fix; it passes on the last code. |
| Shared, `lib/__tests__`, all tests that read source from disk (last code) | 350 of 350 files, 6684 tests passed, 1 todo |
| Organization record, device record actions (before the review fixes) | 24 files, 587 tests passed |
| ESLint, changed files | no finding |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 68 passed, 0 failed, 0 skipped |
| Docs search | no text describes a changed control wrongly; nothing changed |
| Playwright specs | no changed test id; not run |

Left to CI: the rest of the web suite, all API, agent and integration suites, Playwright.

Seen red before the fix:

- S13: 27 tests, no question on Cancel, Escape or a click beside.
- S14: 6 tests, write controls shown to a reader.
- T18 recipe forms and T-short 10: 18 tests.
- T18 admin and tool sources: 26 tests failed at first. Six of those, for Withdraw advisory, failed because my test had no list to work on. After that was put right they were run against the old source: the three that ask, and the one for staying while it is sent, fail there.
- W24: 16 tests, no question, no link, codes instead of words, no organization.
- Review points: 6 tests. Two of those failed on a missing import; after that was put right, the one for an agent of all organizations was seen red with the check taken out. The one for an agent of one organization guards the other side and was never red for its own reason. The test for Withdraw advisory while sending passed at once, because its fix was in already; it fails on the old source.

Refused calls: none.

## Not verified

- No browser, no screenshots, no layout at 390, 1024 or 1280 px, no screen reader.
- The translations were written by me and checked by the reviewer subagent, by no native speaker.
- Node here is 22.24.0; the repository pins 22.23.4.
