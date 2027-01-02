| Point | Result | Where, and what |
|---|---|---|
| 1a. A deleted source asks about the tier of its tools | fixed now | `toolSources/ToolSourceDetail.tsx`, `remove` |
| 1b. A switch that is off for now leaves the Tab order | fixed now | `shared/Switch.tsx`, `ariaDisabled`; `DiscoveredToolsTable.tsx` passes it while a row is saved |
| 1c. Severities are not marked as missing | fixed now | `steps/WhatItDoesStep.tsx`, `severitiesMissing`; set by `AgentCreateFlow.tsx` |
| 1d. The focus falls to the body when the create flow closes | fixed now | `AiAgentsPage.tsx`, `closeCreate` |
| 2. "Next" is off without a reason | fixed now | `AgentCreateFlow.tsx`: it can be pressed, stays on the step, says why and goes to the place. The same for a jump ahead in the stepper |
| 3. Buttons of a row in the capability picker | fixed now | `CapabilityPicker.tsx`: "Review: …", "Stop tracking: …", "Remove: …". "Remove" stands at an unknown entry and not at a capability, so it names that entry |
| 4. Another row's choice is not announced | fixed now | `DiscoveredToolsTable.tsx`: the newest event is read out |
| 5. Test of a tool that is off | fixed now | `DiscoveredToolsTable.tsx`: off with the reason for a tool that is off, and for a source that is not active |
| 6. Two headings of the edit drawer | fixed now | `AiAgentForm.tsx` (two lines) and the value of `aiAgentsPage.schedules.title` in 8 languages |
| 7. The page of a tool source on a phone | fixed now | `DiscoveredToolsTable.tsx`: the list of tiers can shrink, the buttons above the tools wrap. At 360 px: 0 px too wide in English and in German (German before: 133 px) |
| ST2. "Run now" runs for the selected organization | fixed now | `AiAgentsPage.tsx`, `runNowButton`: the organization of the row, otherwise the selected one |
| ST5. The tier that is shown cannot be confirmed | fixed now | `DiscoveredToolsTable.tsx`: button "Confirm tier" beside the list, in 8 languages |
| ST6. The tools of a source: switch and actions out of view | fixed now (this list only) | `DiscoveredToolsTable.tsx`: both stay at the right edge at 1280 and 1024, the name wraps. The other lists of ST6 are not in this package |
| ST26. The organization's name runs under "Runs" | fixed now | `AiAgentsPage.tsx`: the buttons go below the text on a phone |
| WB7. Switch and Test outside their card at 360 px | was fixed already | The row of the card already wraps on the branch that this one starts from; point 7 took away what was still too wide. Measured: switch and Test end at 130 px (German 147 px) of 360. No commit of its own |
| WB18. Dates in the list of tool sources | fixed now | `toolSources/statusChip.tsx`, `formatDiscoveredAt` uses `formatDateTime` |
| A long organization name on the page of the AI agents at 360 px (added last) | fixed now | `AiAgentsPage.tsx` (row of a disabled agent; the other row was done with ST26), `settings/OrgName.tsx`. Disabled row before: page 6 px too wide, name ends at 366 px in a card that ends at 343, two buttons over it; after: 0 px, name ends at 331, no button over it. The same in English and German |

Work branch: `fix/agents-and-tools-second-step`, from `origin/fix/shared-parts-joined-42`. There is no pull request.

## Deviations

1. **1a.** Your lines were `flushSync(() => setTools([]))`. The list is now emptied through `updateTools`, and "N tools found" is taken back with it. Otherwise a read that was still on its way brought the tools back, and a source that was just discovered read out "0 tools found." on its way out.
2. **1b.** Only the wait while a row is saved uses `ariaDisabled`. A switch that needs the tier first (not saved, or in need of review) stays `disabled` as before.
3. **2, acknowledgement.** `ModeChoice.tsx` is not in "Yours", so the box has no `aria-invalid`; the flow finds it by its test id. Optional lines are below.
4. **2, every kind taken.** All kinds are off then, so none can take the focus. It goes to the choice of owner where this person can choose another one, otherwise to the heading of the step. Nothing else is asked for at that moment: a name would not help.
5. **2.** The line of the acknowledgement and of the taken kinds goes away once it is put right. The lines for name and severities stay until the next "Next", as before.
6. **5.** What the server does (`apps/api/src/routes/toolSources.ts`, `/:id/tools/:toolId/test`): 403 for a tier other than 1, 404 for a tool that is off or removed, 503 for a source that is not active. Tools of tier 2 and 3 still have no Test button, as before; an off button on each of them would only add noise.
7. **6, schedules.** No kind of agent can have sweeps only: Alert triage also has weekly reports, Fleet designer has designs, Patching has patch plans (`SCHEDULE_KINDS_FOR_AGENT_KIND` in `AiAgentSchedulesSection.tsx`). So the condition would always give "Schedules", and only the text of the key changed. `AiAgentSchedulesSection.tsx` is untouched.
8. **6, heading.** The drawer also got "Safety and oversight", the next name of the wizard. Without it, limits and protected resources would stand under "What it does".
9. **7.** `min-w-0` is on the list and on the box around it: a box that wraps does not let its content shrink by itself. The row with Test already had `flex-wrap`.
10. **ST5.** The button is not shown for a tool that was removed upstream, nor while another tier is chosen; Save and Discard stand there then. Its accessible name has the name of the tool. After the answer the focus goes to the list of tiers, as after Save.
11. **ST6.** The order of two columns changed: Flags now stands before Enabled, so that the switch and the actions are neighbours at the edge. The tier is partly under them until the table is scrolled. For that reason the table pans when a button beside the tier gets the focus by keyboard (measured: Discard is clear of them at 1280 and 1024 in both languages).
12. **ST26.** A single very long word as the organization's name was wider than the row by itself. It is cut with "…" now, with your line in `settings/OrgName.tsx`. For the text of both rows I used `basis-64` and not your `basis-full sm:basis-0`: at 360 px it gives the same picture, and above 640 px the buttons still go below when the text would get less than 256 px. The other users of `OwnerOrgName`, read in the code and not measured: in `TicketFormsCard.tsx` a long name is now cut in its row; in `DeliverableTemplatesPage.tsx` and `TicketChecklistTemplatesPage.tsx` the name stands in running text, where the two classes do nothing.
13. **ST2.** An agent for all organizations still needs a selected one. Who may press the button is unchanged, and the server decides as before.

## Measured

The production build in a headless browser with made-up data (three tools, one with a long name; a patch agent of an organization with a name of one long word).

| | Before | After |
|---|---|---|
| Tool source, 360 px, English / German: page too wide by | 0 / 133 px | 0 / 0 px |
| Tools table, 1280 px (ends at 1256): the switch ends at, English / German | 1650 / 1831 | 1130 / 1129 |
| The same: Test ends at | 1810 / 2036 | 1212 / 1229 |
| Tools table, 1024 px (ends at 1000): the switch ends at | 1650 / 1831 | 874 / 873 |
| The same: Test ends at | 1810 / 2036 | 956 / 973 |
| AI agents, 360 px: page too wide by | 6 / 6 px, name under the buttons | 0 / 0 px, buttons below the text |

English measured 0 px before, and not 87 px as in your note, because this branch already had the wrap in the card.

## Checks

All on the last commit of the work branch.

- **Web tests:** 738 of the 738 chosen files ran and passed: 13,997 tests passed, 1 is a `todo`. Chosen: every test of `toolSources`, `settings`, `shared` and the languages, of the users of `Switch`, and every web test that reads source from disk. The rest of the web tests did not run.
- **`npx astro check`:** 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 78 of 79 checks passed in the run. `golangci-lint` failed there because a system header (`pcap.h`) was not installed; after installing it, the same command alone gave 0 issues. Nothing under `agent/` changed.
- **In the browser:** only the measurements above and looks at their pictures. Everything in "To look at in a browser" is still to be done by a person.

Not run: API tests and integration tests, because nothing under `apps/api` changed.

One reviewer read the difference of the points 1 to 6; the later points were not reviewed by a second reader: nothing serious, six findings. Five are fixed (deviations 1, 4 and 5, and the wording of the reason at Test); the sixth is the first decision for the owner.

## Seen red

- 1a: the page asked on leaving (`[true]` instead of `[false]`); later "0 tools found." in the status region.
- 1b: no `aria-disabled` on the switch, in `Switch.test.tsx` and in two tests of the table.
- 1c: no `aria-invalid` on the severities, in the step and in the flow.
- 1d: the heading did not have the focus after Cancel, after the discard question and after Create.
- 2: "Next" was disabled (acting alone, designer, every kind taken); no reason for the jump in the stepper; the focus on an owner that offers no choice; a reason that stayed after it was put right.
- 3: the names were only "Review", "Stop tracking" and "Remove".
- 4: the region still said "was not kept" for the first row after a choice in the second.
- 5: no `aria-disabled` on Test, for a tool that is off and for a source with the status error or disabled.
- 6: no heading "What it does", and no group "Schedules" for triage, designer and patch.
- 7: no `min-w-0` on the list of tiers. ST6: the order of the columns, then no class that keeps them at the edge; no panning to a button with the focus. ST26 and the disabled row: no group around the buttons, and no limit on the name. A test environment without layout can only hold the classes; the proof is the table "Measured".
- ST2: the button was off without a selected organization, and sent the selected organization instead of the one in the row.
- ST5: no button "Confirm tier", in the table and in the card.
- WB18: `10/13/2026, 12:05:00 PM` instead of `13.10.2026 …`.

Changed tests: three that expected a `disabled` control (the switch while a tier is saved, "Next" without the acknowledgement, "Next" with every kind taken) now expect the new behaviour. The gate itself is still tested. The test that presses Test now uses an enabled tool.

## To look at in a browser

1. **Delete a source.** A tool source with one tool. Choose another tier for the tool, do not save, delete the source. Expected: no question, the list of sources opens.
2. **Switch while saving.** An enabled tool, a slow network. Choose a tier, press Save, Tab to the switch. Expected: it is pale, takes the focus, a press does nothing, and it keeps the focus after the answer.
3. **Acting alone.** AI → Agents → New agent, a name, the mode for acting alone, Next. Expected: the page scrolls to the acknowledgement, its box has the focus, the reason stands above and is read out.
4. **Every kind taken.** An organization with an agent of every kind. New agent, Next. Expected: the reason, and the focus on the choice of owner; choose the other owner, and the reason goes.
5. **Severities.** New agent, Alert triage, step What it does, no severity, Next. Expected: the focus on the first severity, and a screen reader says "invalid".
6. **Closing the flow.** Cancel, Cancel with the discard question, and Create. Expected: the next Tab starts at the page heading. Look whether the page jumps.
7. **Test.** A source with a tier 1 tool that is off and one that is on, and a source with the status Error. Expected: Test is pale, with the reason in the tooltip; on a phone there is no tooltip, so look whether that is enough.
8. **Two rows.** Two tools and a second browser. Choose a tier for the first, change the same tool in the second browser, press Re-discover. Then choose a tier in the other row with a screen reader on. Expected: the new choice is read out.
9. **Drawer.** Edit an Alert triage, a Fleet designer and a Patching agent, at 360 px too. Expected: the headings What it does, Safety and oversight, and the section Schedules.
10. **Phone.** A tool source with a tool of each tier, 360 px, English and German, light and dark. Expected: no scrolling sideways; list, switch and Test inside the card.
11. **Tools table.** The same source at 1280 and 1024 px. Expected: switch and Test at the right edge while the rest scrolls below them, with no text showing through, in dark mode too. Choose a tier and press Tab: Save and Discard come out from under the columns.
12. **Confirm tier.** A source that was just discovered. Press "Confirm tier". Expected: "Review needed" goes, the switch can be used, the focus is on the list of tiers.
13. **Run now.** Two organizations, each with its own enabled patch agent, and "All organizations" selected. Press Run now in the second row and open the run. Expected: it belongs to the second organization.
14. **Agents on a phone.** The same page at 360 px. Expected: the buttons below the text, also in the section of the disabled agents.
15. **Dates.** A browser in English, Breeze in German, the list of tool sources. Expected: `13.10.2026`.

## Decisions for the owner

1. **The texts in "Schedules" still speak of sweeps only** ("No sweep schedules yet.", also for a Patching agent or a Fleet designer, which cannot have a sweep). That was so before. Recommendation: make `description`, `partnerOnly`, `loadFailed` and `empty` under `aiAgentsPage.schedules` neutral in all 8 languages, for example "No schedules yet."
2. **The reason at Test is a tooltip.** Screen readers read it; a touch screen shows nothing. Recommendation: leave it, as the other controls of the table do the same.

## Lines for files of others

`apps/api/src/data/docsIndex.json` holds a copy of the documentation. Run `scripts/build-docs-index.ts` when the package is joined, as `ai-agents.mdx` changed by one name. No check fails without it.

`apps/docs/src/content/docs/features/tool-sources.mdx`, line 64, the last sentence ("To keep the tier that is already shown, pick another tier, …") becomes:

```
To keep the tier that is already shown, press **Confirm tier** beside it.
```

Line 34, step 6: "… stays off until you set its tier and save it" becomes "… stays off until you save its tier, or press **Confirm tier** to keep the one that is shown".

`apps/docs/src/content/docs/features/ai-agents.mdx`, line 53 (no name changes there, so it is left to you): "has a **Run now** button; select a single organization first" becomes "has a **Run now** button. For an agent of all organizations, select a single organization first".

Optional, so that the acknowledgement is marked like the other fields. `settings/aiAgents/ModeChoice.tsx`, a new prop, and on both boxes with the test id `ai-agent-act-ack`:

```tsx
  /** "Next" was refused because the acknowledgement is missing. */
  ackMissing?: boolean;
  // on both boxes
  aria-invalid={ackMissing && !actAck ? true : undefined}
```

`PurposeStep.tsx` would pass it on, and `AgentCreateFlow.tsx` could then drop `ACKNOWLEDGEMENT`.

Done already: `features/ai-agents.mdx` calls the section **Schedules** in its steps. `features/tool-sources.mdx` already says that a tool must be enabled before a test.

## Release note

AI agents and tool sources are easier to use by keyboard and screen reader. When you create an agent, **Next** now tells you what is missing and takes you there. **Test** on a tool is off, with the reason, when the tool or its source is not active. In the editor of an agent, the section **Scheduled sweeps** is now called **Schedules**.

When a tool needs review and its risk tier is already right, press **Confirm tier**. The list of tools keeps its switch and its actions in view, and it fits on a phone. **Run now** on an agent of one organization now always starts the run for that organization; before, it used the organization that was selected at the top.

## Pull request text

fix(web): AI agents and tools: a waiting switch keeps its place, and "Next" says what is missing

```
Refs #14905

## What changes

- **Create an agent:** "Next" can always be pressed. Without the acknowledgement for acting alone, or with every kind taken, it stays on the step, says why and moves the focus there. A jump ahead in the stepper does the same. What an agent may do, and when it needs the acknowledgement, is unchanged.
- Severities that "Next" asked for are marked as invalid.
- Closing the create flow puts the focus on the page heading.
- **Capability picker:** Review, Stop tracking and Remove name the capability or the entry.
- **Edit an agent:** the drawer uses the headings of the create flow, and "Scheduled sweeps" is now "Schedules", because every agent with this section can have another schedule than a sweep.
- **Tool sources:** the switch of a tool keeps its place in the Tab order while its row is saved (`ariaDisabled` on the shared `Switch`; other users are unchanged).
- Test is off, with the reason, for a tool that is not enabled and for a source that is not active. The server refuses both.
- A new choice of risk tier is read out while another row says that its choice was dropped.
- Deleting a source no longer asks about a tier that was not saved for one of its tools.
- A tool that needs review gets a button **Confirm tier**, which sends the tier that is shown. Before, only a detour over another tier could do that.
- The tools table keeps the switch and the actions in view at 1280 and 1024 px, and the page fits at 360 px.
- **Run now** in the row of an organization's agent starts that organization's run, not one for the selected organization.
- The buttons of an agent go below its text on a phone.
- The list of tool sources writes its dates in the chosen language.

## Tests

Every point has a test that was red before the change. Web tests, `astro check` and `pnpm pre-pr` were run; the counts are in the hand-off.

pt-BR strings are machine-drafted pending native review
es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review
```
