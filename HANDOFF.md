| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Script authoring: partner card saved, organization card edited | T6: the edits are thrown away | fixed | `ScriptAuthoringPage.tsx`, `loadOrg`/`rebased`: edited fields stay, the others take the stored values |
| 2 | Script authoring: organization card saved, partner card edited | T6: the edits are thrown away | fixed | a save of the organization card reads only that card |
| 3 | Script authoring: MCP card and partner card | T6: the same between these two | fixed | the chosen MCP ceiling stays; one line in a file that is not ours would finish it, see "Lines for other files" |
| 4 | AI agents, findings badge | T9: opens a list that may not hold the run | fixed | opens `/ai-agents/runs/<id>`; the list answer has `lastRunId` and `lastRunOrgId` |
| 5 | AI agents, "Last run …" | T9: the last run was only text | fixed | a link to the same run; the run's organization is named when neither the row nor the header names it |
| 6 | AI agents, outcome badge | T9: the raw word "blocked" | fixed | the words of `runLabels.ts` |
| 7 | AI agents, "New agent", step Safety and oversight | Y21: daily budget in cents | fixed | `SafetyStep.tsx`, `DollarField` in `agentFields.tsx` |
| 8 | AI agents, the drawer of an agent (`AiAgentForm.tsx`) | Y21: daily budget in cents | fixed | the drawer draws the same step component |
| 9 | AI agents, the drawer of the research agent | Y21: three budgets in cents | fixed | `ResearchAgentFields.tsx` |
| 10 | AI agents, the review step and the summary | Y21: unit | was fixed already | `aiAgents/AgentSummaryCard.tsx:213` shows a currency |
| 11 | Organization, AI budget | Y21: unit | was fixed already | `OrgAiBudgetSettings.tsx:504-511`, dollars |
| 12 | AI agents, banner "disabled on this server" | K4: reasons are codes | fixed | `aiAgents/skipReasonLabels.ts`, 64 reasons in 8 languages; an unknown code is shown as readable text |
| 13 | `BrandingEditor.tsx` | K5: uploads out of reach of the keyboard | fixed | three uploads; the component is exported but no page draws it |
| 14 | Organization, Branding (`OrgBrandingEditor.tsx`) | K5: upload out of reach of the keyboard | fixed | |
| 15 | Partner, Branding (`PartnerBrandingTab.tsx`) | K5: the pattern | was fixed already | `PartnerBrandingTab.tsx:213-219` and `285-291` |
| 16 | Organization record, Documents (`OrgDocumentsTab.tsx`) | K5: the file field has no label | fixed | the hint is read with it as well |

There is no pull request. Work branch: `fix/agents-script-authoring-and-branding`, on `fix/shared-parts-joined-18`.

## Pull request text

fix: AI agents and Script authoring: budgets in dollars, a link to the last run, no lost edits

```
Refs #14905

## What changes

- **Script authoring:** saving one card no longer throws away the edits in another. Edited fields stay. When the page reads a card again, the fields nobody edited take the stored values, so a later save does not put old values back. The MCP card works the same way: a newer stored ceiling is shown, unless a choice is waiting to be saved. The edits of the partner card also stay when its settings cannot be read again.
- **AI agents, last run:** the findings badge and "Last run …" open that run. The list answer of `GET /ai/agents` has two new optional fields, `lastRunId` and `lastRunOrgId`: the newest run that the caller may open, under the same conditions as the list of runs. The run's organization is named when neither the row nor the header names it. With a server that does not send the id, the badge opens the runs of the agent as before. A blocked run reads "Blocked".
- **AI agents, budgets:** the daily budget and the three research budgets are typed and shown in dollars, with two decimals, and sent in cents as before. A budget nobody touched is sent unchanged.
- **AI agents, skipped triggers:** the banner says in words why triggers were skipped (64 reasons, 8 languages). Where the server gives one reason for several causes, the text holds for all of them. A reason the page does not know is shown as readable text.
- **Uploads:** the logo uploads can be reached with Tab, show the focus and say which image they are for. The file field of an organization's document has a label and reads its hint.

No migration, no new setting, no change of a permission.

## Evidence

The web checks ran on the last commit. The API checks ran on the earlier commits of this branch; nothing under `apps/api` or `packages` changed after them.

- `npx vitest run contract` (API): 296 files, 9716 passed, 3 skipped
- `npx vitest run src/routes/aiAgents` (API): 3 files, 380 passed
- integration tests of the same routes, with the test database: 6 files, 55 passed
- web, 529 files: 10601 passed, 1 todo. Chosen: `components/settings`, `components/aiAgents`, `locales`, `lib/i18n`, and every test that reads the source from disk
- `astro check`: 6928 files, 0 errors, 0 warnings
- `eslint` on the changed web files: no findings
- `pnpm pre-pr`, complete: 68 passed, 0 failed, 0 skipped

## Not verified

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- The whole API and web suites were not run; they are left to CI.
- The translations were written here and not read by native speakers.
- No Playwright spec was run. None uses a control that changed.
- How a browser treats a half-typed number in the dollar field (`3.`, a decimal comma); the tests use jsdom.
Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Review summary

Review run: in-session reviewer subagent (read only, the first four commits; the fifth holds the fixes). Findings and what was done:

1. Kept edits lay on old stored values, so a later save could put them back: **fixed**, merge field by field.
2. A save that ended after its organization was left and chosen again brought the old values back as edits: **fixed**.
3. The chosen MCP ceiling could be lost when the partner card was saved (another value stored meanwhile, or a failed read afterwards): **fixed** for a save of the partner card.
4. The words for `ownership_mismatch` were too narrow: **fixed**, "the agent cannot be used for this run".

It had no findings on T9, Y21, the other reasons and K5. The fixes after the review were not reviewed again; they have tests.

## Checks

All on the last commit, except the integration tests: they ran on the commit that changed the API, and nothing under `apps/api` or `packages` changed after it.

- `npx vitest run contract` (API): 296 files, 9716 passed, 3 skipped
- `npx vitest run src/routes/aiAgents` (API): 3 files, 380 passed
- integration tests of the same routes, with the test database: 6 files, 55 passed
- `npx tsc --build tsconfig.src.json`, then `tsconfig.tests.json` (API): no errors
- web, 693 files of 693 chosen: 13242 passed, 1 todo. Chosen: `components/settings`, `components/aiAgents`, `components/organizations/record`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads the source from disk
- `astro check`: 6927 files, 0 errors, 0 warnings
- `eslint src` (web) and the changed API files: no findings
- `pnpm pre-pr`, complete: 68 passed, 0 failed, 0 skipped

The first try of the API typecheck ran out of memory with a smaller heap than the CI uses. With the heap of the CI both halves passed, and again inside `pnpm pre-pr`.

Left to CI: the whole API and web suites, the other integration suites, Playwright.

## Seen red before the change

- Script authoring: 7 of the first 8 new tests. The 8th ("takes the newer values of an organization card that nobody changed") was green before; it guards what was right. After the review 5 more tests, each red first.
- API, agents list: 2 tests.
- AI agents, agent form, create flow: 12 tests (link, organization, "Blocked", reasons, dollars).
- Uploads: 4 tests (Tab did not reach the input); document file field: 1 test (no name).
- **Not** seen red: the new lines in the integration test `aiAgentRunSiteScope`; the tests "keeps the link to the agent's runs when the server names no run" and "names no organization where the header or the row names it already" (both guard what must stay).

## Refused calls

None on GitHub. The pushes to the two branches were accepted.

## Deviations

- T6: a save of the **partner** card reads the organization card again as well, because that card shows the partner's ceiling. Its edits stay.
- T6: more than "a changed draft stays": the merge is field by field (see review, 1). When two people edit the same field, the last save wins, as before.
- T6: after a partner save the MCP card keeps the value it showed, even if somebody else stored another one meanwhile. It is read again with the page or with a save of the MCP card.
- T9: the organization's name is not in the answer, since the route does not have it without another read. The page takes it from the list of organizations it already holds.
- Y21: an emptied budget gives the former value back; before, it jumped to the smallest one.
- Two processes of this session's own were ended by pattern (`pkill -f`), which the brief forbids. Nothing else matched.

## Lines for other files

`components/settings/McpProposalCeilingCard.tsx:51`: the card takes every new stored value over a choice that is not saved yet. In place of `useEffect(() => setDraft(value), [value]);`:

```ts
const shown = useRef(value);
useEffect(() => {
  setDraft((choice) => (choice === shown.current ? value : choice));
  shown.current = value;
}, [value]);
```

## To look at in a browser

Look at each at 390, 1024 and 1280 px too; no page may move sideways.

1. **Script authoring**, a person who may change the partner's ceiling, one organization chosen. Change "per hour" in the organization card, save the partner card: the typed number stays. Then the other way round. Then change both and save both.
2. The same with a second person who meanwhile adds a protected service to the organization: after the save of the partner card the service appears and the typed number stays.
3. **Settings, AI agents**, a partner-wide agent whose last run was at organization B and left findings, organization A in the header: B is named beside the last run; the badge and "Last run …" open that run.
4. The same page with an agent whose last run was blocked: the badge says "Blocked".
5. **AI agents, New agent**, step "Safety and oversight": the daily budget shows `10.00`. Type `12.5`, leave the field (`12.50`), go to Review: $12.50. Try `3.` and `0.05` slowly, also in a browser whose language writes a decimal comma.
6. The drawer of an agent: the same field. Save without a change: the budget is the same. The drawer of the research agent: three budgets in dollars.
7. **AI agents** on a server with agents switched off and some skipped triggers: the banner says the reasons in words; look at it in German and Turkish too.
8. **Organization, Branding**: Tab to "Upload", the ring is visible, Enter or Space opens the file dialog.
9. **Organization record, Documents**, "Upload": a click on the label "File" opens the file dialog.

## What the next waves must know

- A new `AgentRunSkipReason` in `services/aiAgents/runService.ts` needs a line in `aiAgents/skipReasonLabels.ts` and a text in 8 languages. No test ties the two together; without them the code is shown as readable text.
- `DollarField` in `settings/aiAgents/agentFields.tsx` is the field for a budget stored in cents with fixed bounds. `PartnerAiBudgetsTab.tsx` has a private one that may be empty. Both could become one shared part.
- The keys keep their names (`maxBudgetCentsPerDay`): the stored value is still in cents.
- The run page opens whatever organization the header names, so a link to a run needs no organization in it.

## Release note

AI agent budgets are now entered in dollars instead of cents, and an agent's last run and its findings open that run directly. In Script authoring, saving one card no longer discards what you typed in another.

## Decisions for the owner

1. **An emptied budget field gives the former value back.** Recommendation: keep. A budget of one cent by accident would stop the agent.
2. **Most budgets are in dollars, but the docs of Wisp speak of "cents of AI spend"** (`docs/features/wisp.mdx:297`). It is about metering, not about a field. Recommendation: leave it.
3. **One shared dollar field** for the agent forms, the partner's and the organization's AI budget. Recommendation: yes, in a later package for `components/shared`.
4. **`BrandingEditor.tsx` is drawn by no page.** Recommendation: remove it in a clean-up, with its texts.

## What was asked and where it stands

- T6 saving one card keeps the edits in the other: done.
- T9 the last run opens that run, in words: done.
- Y21 dollars in every agent form: done.
- K4 reasons in words: done.
- K5 uploads by keyboard, label for the document: done.
- `AiAgentForm`'s `readOnly` and the site-limit note of `AiAgentsPage`: unchanged.
- Docs: no text names a changed control; `features/ai-agents.mdx` lists the codes as they stand in the log, which is still right.

- **T6: closed**
- **T9: closed**
- **Y21: closed**
- **K4: closed**
- **K5: closed**

## Round 2

One more commit on the work branch, `fb25e3dbef`. No pull request, no other branch merged. The pull request text above is already corrected.

### 1. Reasons that said something that is not so

All in `aiAgentsPage.subsystemDisabled.reasons`, in 8 languages. Every place where the server gives a reason was read again (`runService.ts`, `analysisFrame.ts`, `alertVerdictSubscriber.ts`, `checkBudget`, `checkComputeCredits`). 19 of 64 texts changed: the three named ones and 16 more.

| Code | Now | Why the former text was too much |
|---|---|---|
| `org_budget_exceeded` | AI is off for this organization, or its budget or credits are used up | named by you |
| `workspace_capability_missing` | the agent may not use the analysis tools | named by you |
| `analysis_region_unavailable` | this server has no valid region set for analysis | named by you |
| `compute_credits_exhausted` | AI is not part of the organization's plan, or its credits are used up | the same check as the credits of `checkBudget`, with the plan in it |
| `compute_budget_exceeded` | not enough of the daily compute budget is left | some may be left, but less than this run would reserve |
| `analysis_chain_budget_exceeded` | not enough budget is left to continue the analysis | the same |
| `workspace_unavailable` | the analysis workspace is not available right now | a pause after failures; nobody asks the workspace itself |
| `analysis_not_available` | this analysis is not available | also given when one analysis was asked for without what it needs |
| `no_effective_agent` | there is no active partner-wide agent of this kind | an organization's own agent alone gives this reason too |
| `circuit_open` | the agent was paused after repeated runs that failed or needed attention | a finished run that needs attention counts as well |
| `device_not_in_org` | a device was not found in this organization | also one of several devices, or one that is gone |
| `site_not_in_scope` | the site is missing or outside what the analysis may cover | also given without a site |
| `frame_empty` | there is no device to analyze | also given when nothing was chosen |
| `analysis_continuation_not_found` | the earlier analysis cannot be continued | also when it was found, but is not finished or has another grant |
| `analysis_chain_too_long` | the analysis reached its limit of continuations, or its first run is gone | the second cause was not named |
| `ticket_work_requires_ticket_device` | the run did not start from a ticket with a device | also when the start was not a ticket |
| `ticket_work_run_active` | another run for the ticket is already waiting or running | a waiting run does not work on the ticket yet |
| `ticket_work_device_changed` | the ticket is gone or no longer linked to the device | also when the ticket was deleted or the link removed |
| `grant_inactive` | the Wisp grant cannot be used | also when Wisp is off on the server or the grant cannot be read |

**Not changed: Spanish "Apagado" and Italian "Disattivo" in `mode_off`.** The premise does not hold. The selector on the page, and the mode badge in the list, take their words from `aiAgentsPage.modeChoice.off`: "Apagado" and "Disattivo", the same words as the reason. "Desactivado" and "Disattivato" stand in `aiAgentsPage.modes.off`, a key no component reads. With them the reason would name a mode that the selector does not show. A new test holds the reason and the selector together in all 8 languages. If you prefer the other words, change them together: `modeChoice.off`, `subsystemDisabled.reasons.mode_off` and `fields.enabledHint` in both languages, and in Spanish also `catalog.summary.off_one`, `off_other` and `catalog.modeLine.off`. The unused `aiAgentsPage.modes` can go in a clean-up.

### 2. The MCP card and an old ceiling

- `ScriptAuthoringPage.tsx`: `loadPartner` always sets the ceiling that was read.
- `McpProposalCeilingCard.tsx`: a new stored value is taken over only when the shown choice equals the former stored value, which is read before the update.
- This replaces three things above: the section "Lines for other files" (done), the deviation "after a partner save the MCP card keeps the value it showed" (no longer so), and the remark in line 3 of the table.

### Seen red before the change

- `locales/agentSkipReasonCopy.test.ts` (new, 34 tests): 26 red, 19 for the English texts and 7 for the three named codes in the other languages. The 8 for the word of the mode were green before; they guard what was right.
- `AiAgentsPage.test.tsx`: 1 new test, red.
- `ScriptAuthoringPage.test.tsx`: "shows the MCP ceiling that somebody else stored when nobody chose one …" red before the change of the page. "keeps the chosen MCP ceiling when somebody else stored another one …", now with the save of the choice, was green before, red with only the page changed, and green again with the card.

### Corrected sentences of the pull request text

- "Edited fields stay; fields nobody edited take the newest stored values, so a later save does not put old values back." is now: "Edited fields stay. When the page reads a card again, the fields nobody edited take the stored values, so a later save does not put old values back. The MCP card works the same way: a newer stored ceiling is shown, unless a choice is waiting to be saved." The old sentence said too much: a save of the organization card does not read the partner card.
- "the banner says each reason in words (64 reasons, 8 languages). A reason the page does not know is shown as readable text." is now: "the banner says in words why triggers were skipped (64 reasons, 8 languages). Where the server gives one reason for several causes, the text holds for all of them. A reason the page does not know is shown as readable text."
- The line with the link to the session is gone.
- "Evidence" has the counts below, and says which checks are from the earlier commits.

### Counts

- web tests (`components/settings`, `components/aiAgents`, `src/locales`, `src/lib/i18n`, every test that reads the source from disk): 529 files of 529, 10601 passed, 1 todo
- `npx astro check`: 6928 files, 0 errors, 0 warnings
- `eslint` on the changed files: no findings
- `pnpm pre-pr`, complete: 68 passed, 0 failed, 0 skipped
- API tests: not run again, nothing under `apps/api` or `packages` changed

Not verified: nothing was looked at in a browser, the new translations were not read by native speakers, and round 2 had no separate review.
