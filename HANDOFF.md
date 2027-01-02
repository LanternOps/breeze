## State
Working: all points are done and pushed, tests and `astro check` have passed. Running now: `pnpm pre-pr`.

# Handoff: keyboard and screen reader, making an AI agent, its runs and the tools of a source

Work branch: `fix/keys-agents-and-tools`, from `fix/shared-parts-joined-24`. No pull request is open.

| Point | Result | What is there now |
|---|---|---|
| S1 risk tier of a tool | fixed now | A choice marks the row "Not saved", with "Save" and "Discard" beside it. Looking through the list, and Enter in it, send nothing. |
| S2 capability box | fixed now | The box is named after its capability. |
| S17 "Next" refuses silently (new AI agent) | fixed now | The focus goes to the first missing field, and the list of problems is an alert that is in the page before the text comes. |
| S19 steps of a new AI agent | fixed now | Each step has a heading, which takes the focus on Next, Back, the stepper and an Edit link, and when the flow opens. |
| S23 runs | fixed now | "Open run" and "Stop the run" name the agent and the time (for a run that has not started: since when it is queued). |
| S23 tools of a source | fixed now | Tier, switch, Test, Save and Discard name the tool. |
| The other places of S1, S2, S17, S19, S23 | left | Not in "Yours". |

No point was fixed already.

## The base: one thing for the owner

An automated message asked to change the base to `origin/fix/shared-parts-joined-38` by merging it. The brief says to merge no other branch, and that message said itself that it is no approval by the owner. So **the merge was not made**. What was looked at, without changing anything:

- `-38` contains `-24`, and a trial merge at commit `00df1b45a5` had no conflict.
- The four source files of this work are the same on both bases, so no point was fixed there meanwhile.
- After the merge, one line has to go from `apps/web/src/lib/__tests__/baselines/controls-have-names.txt`, or that guard fails, because the place is corrected:
  `components/settings/aiAgents/CapabilityPicker.tsx CapabilityPicker field 1`
- That guard and the test helpers of `-38` (`waitingButton`) are not on this base. They were not run or used.

## Deviations

- A tool with a tier that is not saved cannot be turned on: not by its switch, not by "Enable selected", and "Enable all reads" waits and names it. Otherwise it would go live at the old tier while its row shows a stricter one. Turning a tool off always works.
- A choice is dropped, and the row and the status region say so, when the tool's tier or definition changed meanwhile. Otherwise an old choice could be saved over a colleague's.
- A tool that needs review can be saved with the tier it has (choose another one, then go back). The server takes that as the review, as before.
- Leaving the page with a tier that is not saved asks first (`useUnsavedGuard`).
- The runs list and the table of tools use `useListFocus`. After a run is stopped, the focus goes to that run; after "Load more", to the first new run. A failed "Load more" is read out.
- "Create agent" ignores the second half of a double click. It stands where "Next" was, and a test showed that a double click on the last "Next" created the agent.
- What the server says when it refuses a new agent is not in the alert region: its toast is read out already. The list describes "Create agent" instead.
- "Next" is still off (`disabled`) while the acknowledgement for acting alone is missing, or when every kind is taken. Existing tests fix this. See "Decisions".

## Checks

| Check | Result |
|---|---|
| Web tests: every file under `components/toolSources`, `components/aiAgents`, `components/settings/aiAgents` and `locales`, plus `AiAgents*`, `refusedButtons`, and every web test that reads the source from disk | 263 of 263 files ran and passed (of 3,531 web test files), 6,353 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 6,992 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | still running |
| Review | one reviewer, one round, nine findings. Six fixed here (one of them in part: the switch now waits while its tier is saved, the rest is in "Lines for files of others"). The remaining ones need files of others and are in the same section. |

The API, contract and integration tests were not run: no route or service changed.

## Seen red

Each new test was run before its fix and failed for the reason it is about:

- S2: `Unable to find … role "checkbox" and name "Services and startup items"` (the box had an empty name). The first version of this test had a wrong label; it was corrected before the fix.
- S1 and the tools of S23: 14 of 16 new tests, and the changed test "saving a changed risk tier". The request had been sent at once (2 calls for 2 looks).
- Runs: 4 of 4. The link was called "Triage" only, and the focus was on the body after Stop.
- New agent: 7 of 8. The eighth ("leaves the focus where it is when something has it") guards the new behaviour and passed before too.
- After the review: 7 of 7. One of them failed at first because of a wrong made-up answer. With a right one, it was seen red by taking its fix out again.

## To look at in a browser

Nothing here was looked at in a browser or with a real screen reader.

1. `/settings/tool-sources/[id]`, a source with two or more tools that are off, tier 1. Tab to a risk tier, press the arrow keys: no request, "Not saved" appears. Tab, Enter on "Save": one request, the focus is on the list again.
2. The same page sorted by risk tier: save a tier so that the row moves. The focus should go along.
3. The same page with two browser windows: choose a tier in one, save another tier for the same tool in the other, then save some other row in the first. The first says that the choice was not kept.
4. The same page at 375 px: the list, "Not saved", "Save" and "Discard" should wrap inside the card. Look at the long tier names in German and French.
5. `/settings/ai-agents`, "New agent" with the keyboard: the focus starts on the heading of step 1. "Next" without a name: the problem is read and the name has the focus.
6. The same flow to the last step and back with "Edit". Look at the new headings of the steps, also at 375 px.
7. `/ai-agents/runs` with two runs of the same agent, one of them queued, and a viewer who may stop runs: listen to the links and to "Stop"; stop one and see where the focus is.
8. `/ai-agents/runs` with more than 25 runs: "Load more" with Enter.

## Decisions for the owner

1. **Merge `fix/shared-parts-joined-38` into this branch?** Recommended: yes, with the one baseline line above taken out. The trial merge was clean.
2. **Should "Next" be pressable while the acknowledgement for acting alone is missing?** Today it is off, and the Tab key passes over it without a reason. Recommended: yes, go to the acknowledgement and say why, in a small change of its own.
3. **Buttons inside the capability picker** ("Review", "Stop tracking", "Remove") have the same name in each row. They are in no finding. Recommended: name them the next time the file is open.

## Lines for files of others

**`apps/web/src/components/toolSources/ToolSourceDetail.tsx`**, in `remove`. Without it, deleting a source that has an unsaved tier asks about that tier after the source is gone:

```ts
import { flushSync } from 'react-dom';
// after the delete succeeded, in place of `if (mounted.current) void navigateTo(HOME_HREF);`
if (mounted.current) {
  // The source is gone, and what was not saved for its tools with it: nothing to ask about.
  flushSync(() => setTools([]));
  void navigateTo(HOME_HREF);
}
```

**`apps/web/src/components/shared/Switch.tsx`**: a switch that is off for now drops out of the Tab order, so nobody hears why. Add:

```tsx
  /** Off for now: it keeps the focus and says so, and a press does nothing. */
  ariaDisabled?: boolean;
  // on the button
  onClick={ariaDisabled ? undefined : onToggle}
  aria-disabled={ariaDisabled || undefined}
  // in the class list
  (disabled || ariaDisabled) && 'cursor-not-allowed opacity-50',
```

`DiscoveredToolsTable.tsx` can then pass `ariaDisabled` while a row is saved.

**`apps/web/src/components/settings/aiAgents/steps/WhatItDoesStep.tsx`**: the severities are not marked as wrong. Add a prop `severitiesMissing?: boolean`, which `AgentCreateFlow` can set once "Next" was refused for them, and on each severity box:

```tsx
aria-invalid={severitiesMissing && draft.severities.length === 0 ? true : undefined}
```

`AgentCreateFlow` already goes to the first field marked `aria-invalid`. Today it takes the first field of the step, which is the first severity.

**`apps/web/src/components/settings/AiAgentsPage.tsx`**: when the flow closes, the focus falls to the body. In `onCancel` and `onCreated`, after `setCreating(false)`, call the function that `useFocusAfterAction(rootRef)` returns before the state changes, with `rootRef` on the page's outer element, so that the focus goes to the page heading.

**`apps/docs/src/content/docs/features/tool-sources.mdx`**

- Line 44, in place of "you can change it, and your choice sticks across re-discovery": "you can choose another one and press **Save** beside it, and your choice sticks across re-discovery. Until you save, nothing changes, and the tool cannot be enabled."
- Line 62, in place of "the flag clears when you set its tier again": "the flag clears when you save its tier again. To keep the same tier, choose another one, go back to it, and press **Save**."

## Release note

- The risk tier of a tool from a tool source is now saved with a **Save** button beside it. Before, it changed as soon as you moved through the list. A tool with a tier that is not saved yet cannot be enabled.
- Creating an AI agent works better with a keyboard and a screen reader: each step starts at its heading, and a missing field is read out and gets the focus.
- In the list of agent runs, links and Stop buttons say which agent and which time they belong to.

## Pull request text

**Title:** fix(web): keyboard and screen reader for new AI agents, agent runs and tools of a source

**Body:**

Refs #14905

Somebody who works with a keyboard or a screen reader could change a tool's risk tier only by looking through the list, could not hear which capability, run or tool a control belongs to, and was not told why "Next" refused in a new AI agent.

- **Tools of a source:** choosing a risk tier marks the row, and "Save" or "Discard" decides. Until then, the tool cannot be enabled, alone or in bulk. A choice is dropped, and the page says so, if the tool changed meanwhile. Leaving with an unsaved tier asks first. All controls of a row name the tool.
- **New AI agent:** "Next" with a missing field goes to that field and reads the problem. Each step starts at its new heading. "Create agent" keeps the focus while it saves, and a double click on "Next" no longer creates the agent.
- **Agent runs:** links and Stop buttons name the agent and the time. The focus stays in the list after Stop and "Load more", and a failed "Load more" is read out.
- **Capabilities:** each box is named after its capability.

What a tier allows and who may set it do not change. Only the web app changes; new texts are in all 8 languages.

**Tests:** new tests press real keys and check where the focus is afterwards.
