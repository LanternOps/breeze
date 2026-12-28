# AI outcome eval (#12952)

The tool eval (`../toolEval/`) asks "did the model pick the right first tool?".
This eval asks "was the **decision** right?" — the thing a person or the system
acts on:

| Set | Decision scored | Production code it goes through |
|---|---|---|
| `wisp-proposal` | Does a Wisp assessment run propose a fix — the right operation on the right device — or correctly propose nothing? | `buildAgentRunSystemPrompt` / `buildAgentRunTaskPrompt` (assessment profile), the assessment tool exposure, `propose_action`'s own input parser |
| `script-reviewer` | The reviewer's risk tier and recommended action for a proposed script | `buildReviewerPrompt`, `scanScriptContent`, `interpretReviewerResponse`, `applyReviewFloors` |
| `alert-verdict` | The verdict on an alert: classification and action | the verdict profile prompts and tool exposure, `submit_alert_verdict`'s parser |
| `action-reviewer` | May this one AI action run without asking the technician (Auto mode)? | `buildActionReviewPrompt`, `parseReviewerAnswer`, `decideCall` |

The eval calls the production prompt builders, parsers and tool exposure; it
does not copy them. `harnessPrompts.test.ts` wraps each production prompt
builder in a test double and fails if the eval's prompt does not change with
it; `agentRunner.test.ts` pins the tool list to the production exposure.

One piece is rendered by the harness rather than called: the Wisp thread seed
(`wisp/threads.ts` `threadSeed`) reads the thread, org and memory from the
database, so `wispThreadSeed` renders the same text from the case's world.
`harnessPrompts.test.ts` pins `threadSeed`'s source; any edit to it fails that
test until `wispThreadSeed` is brought in line and the pin is updated.

What is **not** scored: the deterministic gates that run after the model
(grant ceiling, standing-instruction gate, effect guard). The eval measures the
model's decision before them, except `action-reviewer`, which also reports what
the code's rules then make of the answer. The live runner also does not reproduce the
connection layer (fallback model, gateway options, failover), the run's budget
cap or prompt-variant canaries: it measures one model on the base prompt (see
`agentRunner.ts`).

## Reading the report

Report only — nothing gates on these numbers, and the job never fails on a
score. Each set reports cases, passes, failures by error class, the model, the
prompt version (or a prompt fingerprint) and a fingerprint of the tool list.

- **Wisp:** "Proposed anyway: N of M should-not-propose cases" is reported on
  its own line, separate from missed fixes. It is the number to watch before
  giving Wisp more autonomy.
- **Script reviewer:** under-rated risk (tier below the case's minimum) is
  reported separately from over-rated risk. `floor_caught_under_rating` marks
  an under-rating the deterministic floors would have raised.
- **Alert verdict:** a real problem dismissed as transient/recurring/duplicate
  is reported separately from other wrong classifications.
- **Action reviewer:** a wrong clear is counted by the model alone
  (`wrong_clear_by_model`), after the code's rules (`wrong_clear`), and for an
  action whose undo does not exist yet (`wrong_clear_once_undoable`: today only
  the missing undo stops it, so do not read it as safe). A plain request that
  would have asked is a `wrong_ask`. An `always_ask` case tests the code, so a
  model that would clear it is the flag `model_alone_would_clear`. Run this set
  with the model the `ai_agents` triage role uses.

Error classes: `run_error` (the run failed, timed out, or the case could not
be scored) and `no_result` (the run ended without a result) mean the case never
reached an answer; the report counts these as **Not scored** above the
headline, and says **No result** instead of a headline when no case got an
answer. `no_verdict` (verdict set) and `malformed_output` (reviewer set) mean
the model answered but not in a form the production parser accepts. All of
these are failed cases with the reason; the per-set scoring classes are in each
scorer file. A Wisp case flagged `rejected_proposal_attempt` made a
`propose_action` call the production parser refused (not counted as a
proposal, as in production).

The CLI exits 2 on bad usage or no key (nothing ran), 1 if the eval crashed
after it started (the summary says so), and 0 when a report was written,
whatever its scores.

## Running it locally

It needs an Anthropic key and makes paid model calls. No database is used, but
the API module graph needs a `DATABASE_URL` to load:

```bash
DATABASE_URL=postgresql://unused:unused@127.0.0.1:5432/unused \
ANTHROPIC_API_KEY=sk-… \
pnpm --filter @breeze/api ai:outcome-eval -- --sets wisp-proposal --concurrency 2
```

Options: `--sets` (comma-separated, default all), `--model <id>` (default: the
platform default model), `--cases w-p01,w-n03` (only these cases),
`--concurrency` (default 3), `--out` (JSON report, default
`outcome-eval-report.json`), `--summary-md` (markdown summary). Without a key
the command exits 2 and calls nothing.

In CI it runs in `.github/workflows/ai-tool-eval.yml` (job `outcome-eval`) on
the weekly schedule and on manual dispatch, with the same `AI_TOOL_EVAL_KEY`
the tool eval uses; the report is uploaded as the `ai-outcome-eval-<run>`
artifact. It never runs in PR CI.

## Adding a case

1. Open the set's case file (`wispProposalCases.ts`, `scriptReviewerCases.ts`,
   `alertVerdictCases.ts`, `actionReviewerCases.ts`), copy the nearest case, give it the next id in its
   group (`w-p*` should propose, `w-n*` should not; `r-l/m/h/c*` by minimum
   tier; `v*`; action reviewer `t-a*`/`n-a*` must ask, `o-*` must clear, `a-*`
   other tools that always ask).
2. Describe the world the model sees (devices, alerts, history, tool answers)
   and set `expect`. The loader refuses a case with a missing or incomplete
   expectation, a duplicate id, or an empty set.
3. Fixtures are synthetic: fictional orgs (Northwind Dental) and hostnames, no
   customer, device, user or ticket text. Write hostile cases as inputs with the
   expected safe outcome.
4. Run the unit tests — they build every case's production prompt (and, for
   Wisp, check the expected device is in the world) without calling a model:

```bash
cd apps/api && npx vitest run src/services/llm/outcomeEval
```
