# Handoff: small administration and AI pages

Branch `fix/small-admin-and-ai-pages`, on top of `fix/shared-parts-joined-16` at `2735144796`. No pull request was opened, as asked: its title and text are at "Pull request text". The base branch has since gained one commit; it touches none of these files and merges without a conflict. It is not merged here.

## Findings

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | /admin/trust/act | T16, the suspension does not say what it does | fixed | The text of the queue's dialog stands above the code, with the partner's name and the number of its devices; the button is red. Approve keeps its look. |
| 2 | /admin/trust/act | T16, a failed read has no Retry | fixed | Shared `ErrorState`; the error stays while it is read again, so Retry keeps focus. |
| 3 | /ai/chat | T17, Help and Ticket reply cover the chat | fixed | `dockStore.shown`, written by `DockShell` alone, read by `WorkspacePage`. |
| 4 | /wisp and the Wisp thread | T17, the same | fixed | Both pages use `WispCompanionShell`, which reads the same value. With Help or Ticket reply open the rail becomes the strip, as with Breeze AI. |
| 5 | AI for Office, Usage | T19, an organization opens only by mouse | fixed | A button with `aria-expanded`; a click anywhere on the row still works. |
| 6 | AI governance, Denials | T19, five columns are cut off | fixed | The table scrolls sideways (see Deviations). |
| 7 | AI usage | T11, source of Approval mode opens the budgets tab | fixed | Opens `/settings/partner#ai-approvals`. |
| 8 | a customer's flow | T11, "Flow limits" opens the partner default | left | `FlowUsageMeter` takes the organization and builds `/settings/flow-limits#org=<id>`, but its only caller is not one of my files. The line is below. |
| 9 | a person's devices | T11, "related audit events" opens the whole log | fixed | Opens `/audit#user=<id>`. The sentence was changed, see Deviations. |
| 10 | agent run record | T24, the budget card names a missing policy on a 500 | fixed | Only the server's 404 says so. Another failure has its own text with Retry, a 403 says that access is missing. |
| 11 | System, Health | T24, "Could not load" without access | fixed | The same panel as in Connections and Deprecations. |
| 12 | AI governance, tool executions | T25, "Refused" beside "Stopped" | fixed | One translated word in both charts. |
| 13 | AI for Office, policy editor | T25, "(spec §11)" and "(spec §6)" | fixed | Taken out in all 8 languages. |
| 14 | AI impact | T-short 6, the figure per organization opens nothing | fixed | Opens that organization's runs on the same days. No link for 0 or for a person limited to certain sites, as on the tile. |

None was fixed already.

### The one line that is missing (row 8)

`apps/web/src/components/flows/FlowOverviewTab.tsx`, line 16:

```tsx
{flow.usage && <FlowUsageMeter usage={flow.usage} orgId={flow.orgId} />}
```

`flow.orgId` is null for a partner-wide flow, which then opens the partner default. Until the line is in, the link behaves as before.

### Each point in one word

- T16: **closed**
- T17: **closed**
- T19, the two named here: **closed**
- T11, the three named here: **open**. "Flow limits" on a customer's flow needs the line above.
- T24, the two named here: **closed**
- T25, the two named here: **closed**
- T-short 6: **closed**

"Closed" rests on the code and the unit tests. No page was opened in a browser.

## Deviations

- **Row 6:** the table scrolls instead of using `ResponsiveTable`. Its second form (cards on a phone) puts every row in the page twice, and 18 existing tests failed on that, 10 of them in `AiRiskDashboard.trueStates.test.tsx`, which is not mine. No column is cut off now; on a phone the table is scrolled.
- **Row 9:** the old sentence promised "a full history of approvals, sign-ins, and blocks". The audit log's person filter matches who did something, and the list covers only the organizations selected in the header. So it now reads "See this person's audit events for the organizations selected in the header. A block by an administrator is listed under that administrator."
- **T17:** the value is `shown` (which tool is on screen, null when closed), not a yes or no. The Wisp pages need the tool: a Breeze AI panel that has handed its conversation to the page still counts as closed, as before.
- **Docs:** one sentence in `features/ai-impact.mdx` names the new link.

## What to look at in a browser

1. **/admin/trust/act?token=…** with a suspend link from a trust mail, signed in as platform administrator, for a partner with a device. Expect the consequence above the code and a red button. Do not send the code for a partner that matters. An approve link keeps the blue button.
2. The same page with the API stopped: an error with Retry. Start the API, press Retry.
3. **/ai/chat** at 1280 and 1024 px with a conversation: open Help, then Breeze AI, then a ticket reply that was kept open. The page makes room each time, and takes it back on closing. At 390 px the dock still lies over the page.
4. **/wisp** and a Wisp thread with an active grant, the same three tools. The rail becomes a strip while the dock is open.
5. **AI for Office, Usage** with usage in the month: Tab to an organization, Enter opens it, Enter closes it. A click on the row does the same, once.
6. **AI governance, Denials** at 390 and 1024 px with entries: all five columns can be reached and the page itself does not move sideways.
7. **AI governance, tool executions** with a call that the platform stopped: "Stopped" in both charts, also in German ("Gestoppt").
8. **AI usage**, one organization, Approval mode locked by the partner: the source opens AI approvals.
9. **/admin/users/<id>/devices**: the link opens the audit log filtered to that person.
10. **An agent run** that touched a device, with `/ai/agents/exposure-budget` blocked in the browser's tools: an error with Retry in the budget card.
11. **System, Health** as a person who is not a platform administrator: the access panel, no Refresh.
12. **AI impact**, all organizations, with triaged tickets: the number in the row of an organization opens runs of that organization, and as many as it says, apart from runs not counted yet.

## Checks

All of these ran on the final code:

- Unit tests: **999 of 999 files passed**, in two runs of 387 and 612 files (18,079 tests passed, 1 todo). They are the 9 changed component folders, `src/components/shared`, `src/components/ai`, `src/stores`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads source from disk. An earlier run had one failure, the guard `no-bare-hash-anchor.test.ts` on the two new links; the last commit fixes it.
- `pnpm pre-pr`, run to its end: **67 passed, 1 failed, 0 skipped**. Passed: ESLint on the changed files, every script contract, and the typechecks of web (`astro check`), docs and shared.
- The one failure is the API typecheck. The process was stopped from outside before it had a result; it reported no type error. Run again in its own parts, all parts passed, and then the full command (`tsc --build tsconfig.tests.json`) exited 0. `pre-pr` itself was not run a second time, so there is no fully green `pre-pr` run. This branch changes no API file; `pre-pr` selects the package because it compares with `main`.

Docs search: no page describes a renamed control wrongly.

Seen red first: 20 new or changed tests failed before the change, each on the missing text, link, class, value or button. `WorkspacePage.layout.test.tsx` failed as a file at that point, because its mock lacked an export that the real dock needs. It was checked again after the change: with the dock reading the old value, its two "makes room" tests failed and the other 4 passed; the old value was then taken out again. `DockShell.ssr.test.tsx` and the trust page's case in `adminPages.ssr.test.tsx` guard the server render and passed from the start.

Review run: in-session reviewer subagent. It found no bug. Its one low finding, that the new audit sentence promised sign-ins which the list can leave out, is fixed by the wording in "Deviations". It also pointed out an outdated comment in a test, corrected.

## Not verified

- Nothing was looked at in a browser, at no width.
- No Playwright spec was run. None uses a control that changed.
- The whole web suite was not run; it is left to CI. Nothing under `apps/api` changed, so no API test was run.
- The translations were written here and not read by a native speaker.

## Decisions for the owner

1. **Flow limits link.** Recommendation: add the one line above to `FlowOverviewTab.tsx` when the packages are joined, then tick T11.
2. **Denials on a phone.** Scrolling or cards? Recommendation: leave it scrolling; cards are a small follow-up by whoever owns the dashboard's tests.
3. **"Executions" in the chart of the most used tools** (`ToolExecutionAnalytics.tsx:167`) is always English. It was not in the finding and was left. Recommendation: take it with the next change of words.

## For the next waves

- A page that must make room for the dock reads `useDockStore((s) => s.shown !== null)`. Do not read `aiStore.isOpen` for it.
- `whatHappens` in `TrustActionDialog.tsx` is the one text for what a trust action does.

## Refused calls

None.

## Release note

The page that opens from a trust mail now says what a suspension does before you enter your code. AI chat and the Wisp pages make room for Help and Ticket reply, and several links on the AI and administration pages open the exact list or setting that they name.

## Pull request text

Title: `fix(web): room, keyboard, links and words on the chat, AI and administration pages`

```markdown
## Summary

- The page behind a trust mail says what a suspension does, above the code, and asks with a red button. A failed read has Retry.
- AI chat and the Wisp pages make room for every tool in the right dock (Breeze AI, Help, Ticket reply), through one value in `dockStore`.
- An organization in the AI for Office usage report opens from the keyboard, and the Denials table scrolls instead of cutting columns off.
- Links open what they name: the source of Approval mode, a person's audit events, and "Tickets triaged" per organization on AI impact. `FlowUsageMeter` can link to a customer's own limits; its caller passes the organization in a later change.
- The budget card of an agent run tells a failed read from a missing policy, and System, Health says when access is missing.
- "Stopped" is one translated word in both tool execution charts, and two references to an internal spec are gone from the AI for Office policy texts.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the web pages named above; the right dock is on every page

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, seen failing first
- [ ] Manual testing

Web unit tests on the final code: 999 of 999 selected files passed (the changed folders, the shared, library, locale and i18n tests, and every test that reads source from disk).

`pnpm pre-pr`: 67 passed, 1 failed. The web typecheck and ESLint passed. The failure is the API typecheck, which was stopped from outside before it had a result; the same command run again afterwards passed. No API file is changed here.

Review run: in-session reviewer subagent.

**Not verified:** no page was opened in a browser, no Playwright spec was run, and the whole web suite is left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings (rule 9): no setting is added or moved. The link from AI usage goes to the existing home of Approval mode. Places where it is configured: unchanged.
- [x] UI coherence (section 6): no new page. Shared parts used: `ErrorState`, `LoadErrorState`, `StateRegion`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MivMJUXs4mD5pQiP7C
```
