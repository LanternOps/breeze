# Model routing and Codex delegation

Moved verbatim from `CLAUDE.md` (2026-10-07).

## Model Routing (cost/speed strategy — benchmarked 2026-09-01)

**Expensive models write contracts and verify claims; cheap models do everything in between; mechanical checks replace expensive review wherever the work is gradeable.** Basis: two head-to-head benchmarks (blind bug-hunt + blind spec→codegen) across Laguna, Codex gpt-5.6-sol med/high, Haiku, Sonnet, Opus — see memory `model-benchmark-codex-claude-laguna-2026-09-01`.

1. **Spec-down (Fable/Opus in-session).** Spend top-tier tokens only on: resolving spec ambiguity, choosing contracts (tenancy shape, cascade lists, API surface), and cross-file reachability judgment. All six models aced a fully-resolved spec (39/39 each); 2 of 3 Claude PRIMARY bug claims died on a file the blind reviewer couldn't see. The orchestrator's value is the contract, not the typing.
2. **Generate cheap — route by access needs, not quality.** Laguna (free, local, ~10× faster): any paste-in-shaped work — spec'd modules, co-located tests, migration drafts from a stated contract. Codex `medium` (flat sub, ~0 marginal): well-scoped repo-touching edits and single-file bug-hunts. Haiku subagents: mechanical repo chores needing tools, with explicit file lists.
3. **Verify mechanically first.** tsc/tests/grep-the-contract before any model review — the cascade-list history is contract tests 5/5 vs human review 0/5. A hidden acceptance suite converts "needs expensive review" into "needs a script."
4. **Review sized by blast radius.** Default: Laguna + Codex `medium` in parallel (~free, ~1 min), orchestrator arbitrates — disagreement is signal; Laguna's hallucinations die at verification (it misread code 2× in the bench — never trust its line-level claims unre-read). Reserve Sonnet (precision: 4/4 real findings, 0 hallucinations) or Opus (depth: found the billing bug nobody else saw) for tenancy/auth/billing/agent-shipped code.
5. **Advisor quorum unchanged** — Fable + codex `gpt-6.3-astra` `xhigh` only for consequential, hard-to-reverse design (see Working Style).

## Codex Delegation

Model: **`gpt-6.3-astra`** (switched 2026-12-13; `gpt-6.2-sol` is the fallback when Astra quota runs out). Effort: **`medium` for the work, `high` for a second opinion, `xhigh` for the advisor quorum.** Always pass `-m` and the effort; the config default is neither.

Benchmarked 2026-12-13 (34 runs, nine Breeze tasks, graded by hidden tests, contract suites and blind verification of findings): at `medium` it found both known bugs, listed all 527 `org_id` tables, met every registration obligation of a new org-scoped table from a four-line brief, passed the hidden tests of a web fix and an API fix, and deduplicated a helper onto the existing canonical one. `high` matched it on every graded outcome at up to three times the tokens. On a plan review `high` had 5 confirmed findings and none wrong; `xhigh` added one blocker no other run found.

Delegate: bug-hunts, review, design-from-plan, tests, issue-sized fixes in API or web, mechanical enumeration, refactors, docs, and the migration + schema + registration work of a new table. Keep with Claude: the tenancy *decision* (shape, org-first vs partner-wide, cascades), visual UI work, and the independent review round of anything Codex writes. Its sandbox has no network, so the orchestrator installs, commits, pushes and opens the PR. Its report is not the gate: the integration contract suites and CI are. Commands, the result table and what was not measured: the **`delegating-to-codex`** skill.

## Gemini Delegation (Antigravity CLI)

**Not a routine route** (decided 2026-12-15). Use Gemini through `agy` only when it is asked for by name or Codex is unavailable.

Benchmarked 2026-12-15 on the read-only tasks of the Codex benchmark, with the same prompts and base tree (Gemini 4 Neon `medium` / `high`, Carbon `high`, Hydrogen `medium`; one run per cell): every completed run found the two known bugs at about the rank Codex gave them, and Neon `medium` listed all 527 `org_id` tables. The bug-hunts took 4 to 58 times the tokens and 3 to 22 times the wall-clock of Codex `gpt-6.3-astra` `medium`. Eight completed runs and five cut off part-way used a whole five-hour quota window, 26% of the weekly limit, so the benchmark was stopped: the write tasks and the plan review were never run.

If it is used: `gemini-4-hydrogen-medium` for a scoped bug-hunt (it matched Neon `medium` at about half the cost), `gemini-4-neon-medium` when depth is wanted, one or two runs at a time, `agy usage` first. Run it with `--sandbox` and `toolPermission: proceed-in-sandbox`; **never `--dangerously-skip-permissions`**, which in a test wrote outside the workspace and reached the network even with `--sandbox`. Commands, the result table and what was not measured: the **`delegating-to-gemini`** skill.

---

