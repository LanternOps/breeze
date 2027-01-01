| # | page | finding | result | note |
|---|---|---|---|---|
| 1a | AI agents | new, edit, switch on, in the list, in the empty list and above the disabled ones | fixed | `settings/AiAgentsPage.tsx`; the row says "View" and the agent opens to read |
| 1b | AI agents: an open agent | Save, Disable and every field | fixed, with a rest | locked from outside; Save and Disable are drawn but cannot be pressed, see "For the next waves" |
| 1c | AI agents: operations it may run alone | promote | fixed | `AiAgentGraduationPanel.tsx` |
| 1d | AI agents: operations it may run alone | revoke | left: the server allows it | |
| 1e | AI agents | "Run now" | left: the server allows it | |
| 1f | stopped agents | reset | fixed | `aiAgents/AgentCircuitNotice.tsx` |
| 1g | schedules of an agent | new, edit, delete | was fixed already | `AiAgentSchedulesSection.tsx`: offered only for an agent of the partner, which a person of an organization is not sent |
| 1h | `AgentSummaryCard.tsx`, `AgentCreateFlow.tsx` | no button of their own to hide | was fixed already | the page opens the create flow, and closes it when the limit becomes known |
| 2a | script authoring | values to read, locked, without Save | fixed | `ScriptAuthoringPage.tsx` |
| 2b | script authoring | reset of a stopped lane | left: the server allows it | |
| 2c | limit for outside proposals | | was fixed already | `ScriptAuthoringPage.tsx` draws `McpProposalCeilingCard.tsx` only with the settings of the partner |
| 2d | AI data policy | values to read, locked | fixed | `OrgAiDataPolicyCard.tsx`; it has no Save button, every field saves itself |
| 3a | Google Workspace | connect, update, disconnect | fixed | `GoogleWorkspaceIntegration.tsx` |
| 3b | Microsoft 365: read access | consent, new permissions, retest, sync, disconnect | fixed | `M365CustomerGraphReadCard.tsx` |
| 3c | Microsoft 365: admin actions | consent, new permissions, retest, disconnect | fixed | `M365CustomerGraphActionsCard.tsx` |
| 3d | Microsoft 365: confirm the tenant | continue, cancel | fixed | the two cards no longer draw `M365ConfirmTenantPanel.tsx`; that file is unchanged |
| 3e | Microsoft 365: older connection | save, disconnect | fixed | `M365Integration.tsx` |
| 3f | user risk | policy | was fixed already | `security/UserRiskPage.tsx` has no control for the policy |
| 3g | user risk | feedback, training | left: the server allows it | |
| 4a | alert delivery: channels | "Create one to start…" for a person who cannot create | fixed | `alerts/NotificationChannelList.tsx` |
| 4b | alert delivery: test this rule set | starts with "No site" | fixed | `alerts/delivery/DeliveryRuleSetPreview.tsx` |
| 5 | configuration policies | own read of the limit | fixed | the shared hook; `page/useSiteLimit.ts` is deleted |

## What was asked, and where it stands

- The five points for people limited to some sites: done, except the rest of point 1 that is named at the end.
- Branch `fix/site-limit-second-group`, from `origin/fix/shared-parts-joined-14`. Pushed. **No pull request was opened**, as asked. `origin/main` was not merged.
- Nothing under `apps/api` or `packages/` changed. In `components/shared` only `SiteLimitNotice.tsx` changed: five new sentences.
- Every page that changed is in the table test `src/lib/__tests__/siteLimitPages.test.tsx`: 14 new pages or states of a page.
- Documentation: "Users and roles" names these settings; "Notifications" says that a limited person always tests with one of their sites.
- `docsIndex.json` was not touched: it has to be rebuilt.

## For the next waves

1. `AiAgentForm.tsx` was not touched, because somebody else changes it. It asks for its lock itself and takes no prop for it. The page therefore puts a disabled `<fieldset>` around it. Until the form takes the state, a limited person sees "Save", "Disable" and "Cancel" greyed out (the X of the drawer closes), and cannot unfold a capability that is folded in, so they read its count and not its operations. What to add:
   - in the props: `readOnly?: boolean;`
   - in place of the line that sets `mayChange`: `const mayChange = useMayChange('ai_agents', 'write', { partnerWide: agent.ownerScope === 'partner' }) && !readOnly;`
   - its `ReadOnlyNote` has to keep asking for the permission alone, so that one reason is said
   - then in `AiAgentsPage.tsx`: pass `readOnly={siteLimited && mayWrite}`, and take away the `<fieldset>`, the `GraduationPlace` provider and its `<div>`; in `AiAgentGraduationPanel.tsx` take away `GraduationPlace`.
2. `components/shared/tabbable.ts` counts a control that is disabled by a `<fieldset>` around it as one that takes the focus. A drawer whose first control is such a one leaves the focus on the page behind it. Line to change, the last condition of `tabbableNodes`: `(node) => node.tabIndex >= 0 && !node.closest('[inert]') && !node.matches(':disabled'),`. It holds for every form in a drawer that is locked by a `<fieldset>`. Inferred from the code, not seen in a browser.
3. `useSiteLimit()` says `unknown` both before the answer and after a failed read. A page that wants to tell the two apart cannot.

## Look at in a browser

Needed: an organization with two sites; person A with access to one site, person B with all sites, both with a role that may write AI agents, organizations, alerts and policies; person C with a role that may only read. Look at 390, 1024 and 1280 px.

1. AI agents, with one enabled agent, one disabled agent, one stopped agent, and an agent with one operation ready to be promoted and one promoted. A: the notice once, no "New", no "Reset", rows say "View". Open an agent: the notice stands in the drawer, every field is locked, "Revoke" works, the X and Escape close it. B: as before.
2. Script authoring, with saved settings. A: values locked, no Save, one notice. C: only the sentence about the role.
3. Settings of an organization, AI data policy with saved days. A: locked, one notice. C: only the sentence about the role.
4. Integrations, Google Workspace, once connected and once not. A: the state and the notice, no form.
5. Integrations, Microsoft 365: connected with both steps, not connected, and with only the older connection. A: one notice each time, no button that connects, renews or disconnects; "Copy tenant ID" stays.
6. Alerts, Delivery. A, without any channel: "No channels configured yet." Test this rule set: the sites of A, the first one chosen, no "No site". A person with no site: one sentence, no result.
7. Configuration policies, with a policy of the organization. A: notice, no "New Policy", no edit, copy or delete.

## Decisions for the owner

1. Configuration policies, when the limit cannot be read and no row says it: the buttons are offered and the server decides. That is the rule of the shared hook; before, nothing was offered until an answer came. Recommended: keep it, so that a failed read locks nobody out. Nothing is offered before the list itself has answered.
2. The older Microsoft 365 and the Google Workspace form are not drawn for a limited person; their state is. Recommended: keep it, a locked form for a secret has nothing to read.

## Deviations

1. Point 1: the form of an agent is locked from outside, see "For the next waves". So that "Revoke" stays usable, the page draws the panel of the operations below the locked form for a limited person.
2. While an agent is open, the notice stands in the drawer and not on the page behind it: one at a time.
3. Google Workspace and the older Microsoft 365 connection: a save that was under way when the limit became known still says how it failed.
4. Test this rule set: "Retry" when the sites cannot be read, for everybody. Without it a limited person would have to load the page again.
5. What was typed before the limit is known goes back to what is saved. An open question closes, also the one before "Revoke".
6. `notifications.mdx` got one sentence that was not asked for.
7. Mocks in three existing test files got what the shared hook reads. One test of the Microsoft 365 card answers by address now, because the card asks one thing more.

one private note for the orchestrator: `apps/api/src/routes/ai/scriptPolicy.ts`

## Review

Review run: in-session reviewer subagent, on the whole diff. Seven findings:

| finding | result |
|---|---|
| "Revoke" in an open agent was locked with the form | fixed |
| operations of a folded capability cannot be unfolded | left: needs `AiAgentForm.tsx` |
| focus stays behind the drawer | left: needs `components/shared/tabbable.ts` |
| the open agent did not say why it is locked | fixed |
| a refused save was silent when the limit came in between | fixed |
| the sites of the delivery test could not be read again | fixed |
| a row that cannot be understood took a known limit away | fixed |

## Checks

| what | result |
|---|---|
| `components/settings`, `integrations`, `alerts`, `configurationPolicies`, `security`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`: 890 files; and every web test that reads the source from disk: 98 files more | 988 of 988 files, 17841 tests passed, 1 todo |
| eslint on the changed files | passed |
| `pnpm pre-pr`, after the last change, with `astro check` | 68 passed, 0 failed, 0 skipped |

The search of the documentation for renamed controls found one sentence that was no longer true for a limited person; it is the one in `notifications.mdx`.

What was seen red:

- All 33 new cases of a limited person in the table test (14 pages or states; 10 questions and forms that close; 7 typed values and late answers; 2 that open to read), with pages that ask for the limit and do not use the answer. 31 of them stop at the first thing they look for, the missing notice; that the buttons are there otherwise is shown by the same list of buttons for a person without the limit.
- Alert delivery: "a test without a site" was offered.
- Taken out one by one: the place of "Revoke", the row that cannot be understood, the refused save of Google Workspace.
- With the former sources of the delivery test, the channel list and the configuration policies: 4 and 4 cases failed. The case "a person without the limit still starts without a site" passes before and after, as meant.

Refused calls: none.

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px and the focus in the drawer were not checked.
- Playwright specs were not run. `AiAgentsPage.ts` and `ScriptAuthoringPage.ts` use controls that did not change their test ids; no spec had to be adapted.
- Left to CI: the rest of the web suite, the API, integration and agent suites.

## Release note

People whose access is limited to some sites now see on the settings for AI agents, script authoring, AI data, Google Workspace, Microsoft 365 and configuration policies that these hold for the whole organization, and are no longer offered changes that would be refused. Testing the alert delivery rules starts with one of their own sites.

## Pull request text

```
fix(web): people limited to some sites see it on the remaining settings pages

Refs #15009, #14905

A person whose access is limited to some sites reads on these pages that the settings hold for the whole organization, and is offered what the server accepts from them.

## What changes

- AI agents: no new, edit, switch, promote or reset. An agent opens to read, with the reason beside it. "Run now" and "Revoke" stay.
- Script authoring and the AI data policy: the values can be read and are locked. A missing permission is said first, and then alone.
- Google Workspace and Microsoft 365: the state, the lists and the sync stay. Connecting, consent, new permissions and disconnecting are not offered.
- Alert delivery: "No channels configured yet." for a person who cannot create one. "Test this rule set" starts with the first of their sites; without a site it says so and asks nothing. The sites can be read again after a failure.
- Configuration policies use the shared read of the limit; their own one is deleted.
- When the limit becomes known after something was opened, the form or question closes and typed values go back to the saved ones.
- Documentation: "Users and roles" names these settings, "Notifications" the sites of the test. New texts in 8 languages.

## Evidence

| what | result |
|---|---|
| `components/settings`, `integrations`, `alerts`, `configurationPolicies`, `security`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`: 890 files; and every web test that reads the source from disk: 98 files more | 988 of 988 files, 17841 tests passed, 1 todo |
| eslint on the changed files | passed |
| `pnpm pre-pr`, after the last change, with `astro check` | 68 passed, 0 failed, 0 skipped |

- The table test opens every one of these pages with a limited person, a person without the limit, and an unknown answer.
- Review run: in-session reviewer subagent. Its findings in the files of this change are fixed.

## Settings

No setting is added or moved.

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px was not checked.
- Playwright specs were not run.
- Left to CI: the rest of the web suite, the API, integration and agent suites.
- `docsIndex.json` needs a rebuild.
- In an open agent, "Save" and "Disable" are greyed out and not taken away, and a folded capability cannot be unfolded, until `AiAgentForm` takes the read-only state.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mkrkp2MvYa9LPf1s6D
```

## The points

1. **open**: in an agent that a limited person opens, "Save", "Disable" and "Cancel" are greyed out instead of taken away, and a folded capability cannot be unfolded, until `AiAgentForm.tsx` takes the read-only state.
2. **closed**
3. **closed**
4. **closed**
5. **closed**
