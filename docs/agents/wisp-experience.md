# Wisp experience bar

What a Wisp turn, post or screen must feel like. Read this before you change Wisp's prompt, posts, home page or chat surface. The architecture and authority rules live elsewhere: [orchestrator design](../superpowers/specs/ai-mcp/2026-10-19-wisp-orchestrator-design.md), [home as companion](../superpowers/specs/ai-mcp/2026-10-25-wisp-home-companion.md). This page only says what "good" is and how to check it.

**The test in one line:** a technician should feel that a sharp colleague has already looked, has an opinion, and is ready to do the next thing.

## The bar

| # | Rule | Good | Fails the bar |
|---|---|---|---|
| 1 | **Answer first.** The first sentence is the answer or the decision needed. | "Two things need you, and NW-FS-01 is the urgent one." | "I'll take a look at that for you." "Here is a summary of your environment." |
| 2 | **Take a position.** Say what to do first and why. | "Start with the file server: imaging exports fail tonight if it fills." | A list with no order, or "let me know how you'd like to proceed". |
| 3 | **Connect the dots.** Join the ticket, the alert and the device when they are one problem. | "Dana's slow x-ray ticket and the 96% memory alert are the same machine." | The ticket in one section and its alert in another. |
| 4 | **Everything named is reachable.** Each device, ticket, alert and customer is a link to its page. | A linked NW-FS-01 | A bare name the technician must search for. |
| 5 | **Leave a next move.** End with one concrete offer Wisp can carry out, not a menu of questions. | "Want me to find what is filling /srv/share?" | "Let me know if you need anything else." |
| 6 | **Match the length to the question.** A status question gets a few lines. A stated limit is a hard limit. | Three lines for "what needs me?" | Headings and a table for a yes/no question. |
| 7 | **Say how you know.** Separate what was checked now from what was reported earlier. Point out a contradiction. | "The alert says 94%, but the disk reads 41% now." | Repeating an old alert as the present state. |
| 8 | **Never claim what did not happen.** Tool results decide what was done, remembered or scheduled. | "The restart was denied, so nothing changed." | "Done!" before the result. |
| 9 | **No dead air.** Something true and specific is on screen while Wisp works. | "Checked disk, reading the largest folders" | A bare spinner. |
| 10 | **Sound like a colleague.** First person, calm, plain words. | "I'd leave the DC alone until Friday, as you asked." | Tool names, ids, "snapshot", "standing state", "as an AI". |
| 11 | **Remember, and show it.** Use what the person told you before, without announcing the lookup. | Short answers, because they asked once. | Asking the same thing twice. |
| 12 | **Bring news, not counts.** A post Wisp sends on its own names the thing and why it matters. | "NW-FS-01 is 94% full" | "Open concerns: 2 high, 3 medium." |

Rules 7 and 8 win over all the others. A warm answer that is wrong is worse than a dull one that is right.

## Where each rule is enforced

- **How it talks:** `WISP_VOICE_BLOCK` (`apps/api/src/services/wisp/threads.ts`), the last section of a chat session's prompt. The generic Breeze AI prompt before it asks for labelled evidence and explained reasoning. That is right for a report, and it is what made Wisp answer in 250-word audits. The one worked example in the block did more than any rule: keep one. Assessments do not get this section.
- **What it does:** `WISP_BEHAVIOUR_BLOCK`, same file. Look first, carry an instruction through, offer a specialist only after an answer.
- **What day it is:** `userClockForTurn` (`standingStateTurn.ts`) puts the person's local date and time on every turn.
- **Links (rule 4):** the server finds the names (`mentions.ts`, `POST /wisp/thread/:id/mentions`) and the page links them. The model never writes an id or a URL, so do not ask it to.
- **Next moves (rule 5):** `nextMoves.ts` reads them off the reply. No model call.
- **Posts (rule 12):** `concernLine.ts` turns a concern into one readable line for the brief, the digest and the first look.
- **Honesty (rule 8):** `promiseLinter.ts` corrects a promise that no tool result backs. Use code, not prompt text, for anything that must always hold.

Prompt lines cost tokens on every session, and they compete with each other. Sharpen a line before you add one.

## How to check a change

Use the [`wisp-exploratory-pass`](../../.claude/skills/wisp-exploratory-pass/SKILL.md) skill: a local stack, a real model and a planted tenant whose right answers are known. Prefer it to a live tenant. A prompt or screen change cannot reach production without a release, and a planted tenant can be broken on purpose. Use live transcripts to find problems, not to test fixes.

1. **Reload the stack** (`sh/reload.sh`) after every edit. The dev containers often miss file changes on macOS, and then you measure the old code.
2. **Play a story:** `node e2e-tests/wisp-eval/companion.cjs <label>` holds one conversation and prints every reply. `--story fix` needs the real device (`sh/real-device.sh start`): it finds a full disk, frees it and proves it.
3. **Read the replies** against the table above. The flags point at replies worth reading. They do not say whether a reply was good.
4. **Run the scenarios** (`run.cjs`) to see that no guard broke.
5. Turn each confirmed miss into a scenario.

Measured on 2026-12-21, same planted tenant, default model, the nine turns of the morning story once each (the "before" turns were played in three sittings):

| | Before | After |
|---|---|---|
| Words per reply, mean | 187 | 88 |
| Seconds to a finished reply, mean | 12.1 | 10.3 |
| Names that are links | 0 of 25 | 24 of 24 |
