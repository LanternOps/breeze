# Handoff: flows, jobs and scripts ask first, keep unsaved work, say what happened

**PR:** #15103, https://github.com/LanternOps/breeze/pull/15103 (branch `fix/automations-ask-and-keep`, tip `5204c5e128`). Not merged, no issue closed.

All eight findings still held on `main` when the work began. All eight points are done as far as the page can do them; points 2 and 7 would be better with more from the server.

## The points

| # | Page | State | What a person sees now |
|---|---|---|---|
| 1 | `/flows` F2 | Done | Disable, for one or several flows, asks first and says that runs in progress are cancelled. List and record use one component, `FlowDisableDialog`. |
| 2 | `/flows` F3 | Done in the page | After several flows are enabled together, the page names those whose webhook secret has to be made again, each with a link to the place for it. Flows it could not check are named too, with Retry. |
| 3 | `/flows/[id]/edit` F1, `/jobs/[id]` F3 | Done | Leaving with unsaved edits warns: link, Back, closing the tab. No warning after a save, without a change, or when an edit was taken back. Uses the existing `useUnsavedGuard`. |
| 4 | `/flows/[id]/edit` F2 | Done | With all organizations in view, a new flow asks for its organization; a person who may do so can choose all. The choice is in the request. Another organization unsets a target that named devices or groups, and the page says so. |
| 5 | `/jobs` F3 | Done | Run now says that the run started and links to it; on a refusal it gives the reason. With no answer, it says that the run may have started and links to the history. |
| 6 | `/scripts` F1, F2 | Done | A library or export list that could not be read shows an error with Retry, never "none". An export list that is only a part says so. |
| 7 | `/ai-script-proposals/[proposalId]` F1 | Done with what the answer has | The script (read only, plain text), expected effect, rollback, run as, timeout, dangerous patterns, findings of the reviewer, devices, runs and the result of the verification. |
| 8 | `/scripts/[id]/executions` F6 | Done | While every unfinished run waits for its device the list is read every 30 seconds. It asks nothing in a hidden tab and reads at once when the tab is back; this holds for running ones too. |

## What the server would have to send

- **Bulk enable of flows:** per flow, whether its webhook secret was cleared. The page now reads each enabled webhook flow again to find out.
- **Script proposal:** the total number of target devices. The page can only say that there may be others than those listed.
- **Script proposal:** the display name of a device (the page shows the hostname), and the organization of the proposal. The page shows neither the organization nor a display name.
- **Script proposal:** what the verification checks, as text that can be translated. The page shows its result and detail, not the check itself.
- **Script export:** the list stops at 5,000 scripts; the page then says that it is incomplete.

## Release note

- Flows: Disable from the list now asks first, for one flow and for several.
- Flows: after enabling several flows together, the page names those that need a new webhook secret.
- Flows and jobs: the editors warn before you leave with unsaved edits.
- Flows: with all organizations in view, a new flow asks which organization it is for.
- Jobs: Run now tells you that the run started, with a link to it, or why it did not.
- Scripts: a library or export list that could not be read shows an error with Retry instead of an empty list.
- Scripts: the page of an AI script proposal shows the script, its expected effect, the devices and the runs.
- Scripts: the run list keeps itself up to date while runs wait for their device.

## Review

Review run: in-session reviewer subagent. Nine findings, seven fixed (`f74557dbe8`), two left with a reason:

- A 5xx answer to Run now that carries a reason is shown as that reason, not as "may have started". An existing test asks for it.
- With the details window open on a waiting run, the list is still read every 2 seconds. This was so before and has its own tests.

The summary is a comment on the PR. The full review is still to be run by the orchestrator.

## Checks

On the final tree (with `main` merged):

| Command | Result |
|---|---|
| `vitest run src/components/flows/` | 592 passed |
| `vitest run src/components/automations/` | 456 passed |
| `vitest run src/components/scripts/` | 536 passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 1807 passed, 1 todo |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped (includes the web typecheck) |

Before the last merge of `main`, after the last code change of this branch:

| Command | Result |
|---|---|
| `astro check` | 0 errors, 0 warnings |
| `eslint` on the three component folders with changes | clean |
| `cd apps/api && npx vitest run contract` (2 shards) | 9467 passed, 3 skipped |

New tests were run before the change and failed for the expected reason: 50 for the eight points, 10 for the findings of the review.

Seen red, by point: 1: 5; 2: 3; 3: 14 (7 flow editor, 7 job editor); 4: 6; 5: 4; 6: 8; 7: 6; 8: 4; review findings: 10. That is 50 for the points and 10 for the review.

**Refused calls:** none.

**Changed on the way:** the comment `@strix-security review` was sent with only that text, but a footer (`Generated by Claude Code`) was added to it when it was posted. Whether the review started was not checked. If it did not, post the comment again by hand.

## Not verified

- No running browser was used. Back, closing the tab and the links in messages are covered by component tests only.
- The complete web suite, the complete API unit suite, the integration suites, E2E and the API typecheck were not run here; CI has to answer for them. `pre-pr` type-checks changed packages only, and no API file changed.
- `astro check`, `eslint` and the API contract tests ran before the last merge of `main`, not after it. `pre-pr` and the page and guard suites ran after it.
- CI on the PR was not waited for.
- No native speaker has read the translations.

## Good to know

- Point 3 is in two commits (`ef2659d1d9`, `8ba5b2760d`). The first was pushed with one red test in `AutomationForm.storedChannel.test.tsx`; the second fixes it.
- `useUnsavedGuard` is unchanged. By reading its code: after "stay" at Back, the browser can show its own question as well.
- No locale key is left without use: `flows:disable.title` and `disable.message` became plural forms.

- This branch has two commits instead of one: the second adds the note about the Strix comment. Nothing was force-pushed.

## Decisions for the owner

1. **Script and channel pickers in a new flow** are not narrowed to the chosen organization. Should they be? Left as it is.
2. **Runs on the proposal page** are a small table of its own, because its answer has only seven fields of a run and `ExecutionHistory` brings filters and Stop. The UI rules ask for an issue to remove such a table; none was made.
3. **Details window on a waiting run:** keep reading every 2 seconds, or slow down here too? Left as it is.
4. **The calm interval** is 30 seconds (`WAITING_POLL_INTERVAL_MS`). The brief gave no number.
