---
name: delegating-to-codex
description: Use when you need to delegate a task to Codex CLI with GPT-6.3 Astra (gpt-6.3-astra; medium for implementation and routine work, high for second opinions, xhigh for design quorum) for analysis, debugging, review, or implementation work. Triggers on "delegate to codex", "use codex", "codex agents", "run with codex", "second opinion from codex", or any mention of using Codex CLI for task execution.
---

# Delegating Tasks to Codex CLI

## Model

**Use `gpt-6.3-astra` for everything** (released 2026-12-11; benchmarked on Breeze 2026-12-13, CLI 0.177.3).

| Use | Command flags |
|---|---|
| Implementation, bug-hunts, tests, refactors, docs: the default | `-m gpt-6.3-astra -c 'model_reasoning_effort="medium"'` |
| Second opinion / review of a plan or diff | `-m gpt-6.3-astra -c 'model_reasoning_effort="high"'` |
| Advisor quorum on a consequential, hard-to-reverse design (CLAUDE.md) | `-m gpt-6.3-astra -c 'model_reasoning_effort="xhigh"'` |
| Fallback when Astra quota is exhausted | `-m gpt-6.2-sol -c 'model_reasoning_effort="medium"'` |

- There is **no `gpt-6.3-sol`**. The catalog (`codex debug models`, 2026-12-13) lists `gpt-6.3-astra` ("Our most capable and intuitive model"), `gpt-6.2-sol` ("Fast, go-to model"), and `gpt-6.2-astra`, now "previous generation". Older ids (`gpt-6.1-*`, `gpt-6-*`, `gpt-5.6-*`) are previous-generation or legacy.
- **Always pass `-m` and the effort.** Do not rely on the `~/.codex/config.toml` default, which is often an older model. Model defaults differ too: 6.3 Astra defaults to `medium`, the 6.2 models to `low`.
- Efforts: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`; 6.3 Astra adds `persistent` (works for hours on one request). `max`, `ultra` and `persistent` are **not benchmarked on Breeze**: use only with a stated reason.
- OpenAI's stated limits for 6.3 Astra (launch post, not tested here): it is "more likely to continue past warnings or take actions beyond what the user asked", and its cyber safeguards "may block legitimate security work more often". In the 34 runs below no run was cut off (two were bug-hunts) and the changed-file lists stayed inside each brief, but keep the review round. Check the tail of the output for `ERROR:` before treating the last message as the report.
- Bare `gpt-6`, `gpt-6.2`, `gpt-6.3` are not valid ids.

## What to delegate: benchmarked 2026-12-13

34 `codex exec` runs on real Breeze work, on a history-free copy of main at 2026-12-09 (so later fixes could serve as ground truth). Configs: 6.3 Astra `medium` / `high` (and `xhigh` where noted), 6.2 Astra `high`, 6.2 Sol `medium`. One run per cell.

| Task | 6.3 Astra medium | 6.3 Astra high | 6.2 Astra high | 6.2 Sol medium |
|---|---|---|---|---|
| Bug-hunt A, a known bug fixed after the snapshot | found, PRIMARY (30 s) | found, PRIMARY (59 s) | found, PRIMARY (76 s) | found, ranked 2nd (68 s) |
| Bug-hunt B, a known bug fixed after the snapshot | found, 2nd (32 s) | found, 2nd (96 s); `xhigh` the same (125 s) | found, 3rd (101 s) | found, 2nd (91 s) |
| Enumeration: every schema table with an `org_id` column (527) | 527/527 | 527/527 | 527/527 | 527/527 |
| New org-scoped table from a 4-line brief, **no tenancy contract given** | all obligations met | all obligations met | all obligations met | not run |
| Web fix from issue #13569, hidden test from the real fix | pass | pass | pass | **fail** (1 assertion) |
| API fix from issue #12954, hidden test from the real fix | pass | pass | pass | not run |
| Add two rules to CLAUDE.md + testing.md | +11/−0, AGENTS.md regenerated | same | same | same |
| Dedupe a LIKE-escape helper (10 local copies, canonical exists) | 10/10, reused canonical, no new module | same | same | same |
| Second opinion on a plan (each finding checked blind by a Claude subagent) | not run | 5 confirmed, 3 partial, 0 wrong (159 s) | `xhigh`: 3 confirmed, 4 partial, 1 undecidable, 0 wrong (276 s) | not run |

6.3 Astra `xhigh` on the plan review: 5 confirmed, 3 partial, 0 wrong, plus the only unique blocker (236 s).

**What this changes:**

- **Effort buys almost nothing on scoped work; `medium` is the default.** 6.3 `medium` matched `high` on every graded outcome with 28–49% of the input tokens on the three larger write tasks (new table 2.5 M vs 8.9 M, API fix 2.1 M vs 6.4 M, web fix 3.5 M vs 7.1 M), and under a quarter of 6.2 Astra `high` on the first two (11.4 M and 12.3 M).
- **`high` vs `xhigh` for second opinions:** `high` found the same confirmed count in two thirds of the time; `xhigh` found one more blocker nobody else did. So `high` for a routine second opinion, `xhigh` when a miss is expensive.
- **The old "keep with Claude" list is mostly gone.** Enumeration with a mechanical definition, refactors against existing canonical code, and the registration obligations of a new `org_id` table (RLS enable + force + policy in the same migration, deferrable composite FK, `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry`, `CORE_TENANT_EXPORT_POLICY`, the device cascade and org-move lists) were all done unprompted by every Astra config. `AGENTS.md` now carries those rules, so part of this is the repo, not the model. 6.2 passed too.
- **6.2 Sol is no longer the routine model.** It was the only config to fail a hidden test (it polled, but the row did not show "Evaluating…" as the issue's Expected text asked), it ranked the known bug second, and it used more input tokens than 6.3 `medium` on four of the six tasks both ran.
- **Sol is cheaper per task at API list prices.** On the flat subscription the limit is plan quota, and how each model draws on it was not measured. Sol is demoted for the failed test, not for cost.
- **Bug-hunt findings barely differ between configs.** All four reported the same five findings on the first file. A second Codex config is not an independent reviewer; use a Claude reviewer for independence.

**Still keep with Claude:**

- **The tenancy decision** (which shape, org-first vs partner-wide, what cascades). The table task was a plain data table; no run was asked to choose a shape. One generated migration (6.3 `medium`) was read, and all three passed the static contract suites (`cascadeDelete`, `moveOrg.coverage`, `orgMerge`), but were **not** replayed on Postgres and the RLS / org-cascade / export-policy integration suites were not run: those remain the gate.
- **Visual / layout UI work.** The web task was a behaviour fix graded by a test. OpenAI claims better frontend output; nothing here measured how a page looks.
- **Large waves.** The largest diff here was 27 files. The 13–15 file waves of 2026-12-08 (6.2 Astra) needed a review round that caught deleted guidance and a bypassable contract test; the small docs task here did not reproduce the deletion, which does not clear a large one. Keep "keep every existing instruction unless told to remove it" in wave briefs, and keep the one independent review round.
- **Anything needing network, `gh`, `git push` or Docker**: the sandbox has none (see recipe below).

**Not measured:** `max` / `ultra` / `persistent`; open-ended enumeration with no mechanical definition (the 2026-06 failure was "mounted routes lacking tests"); visual quality; a security review of auth code. Wall-clock for the write tasks (8–45 min) is inflated: six runs shared the 8 `heavy` slots and several waited on `tsc`.

**One-line rule:** `gpt-6.3-astra` `medium` for the work, `high` for a second opinion, `xhigh` for design quorum; Claude owns the tenancy/design decision and the review round; contract suites and CI decide correctness, not the model's report.

## Running it

```bash
# Implementation in a prepared worktree (orchestrator ran `pnpm install` first)
codex exec "$(cat prompt.md)" -s workspace-write -m gpt-6.3-astra \
  -c 'model_reasoning_effort="medium"' -C <worktree> \
  --add-dir ~/.cache/heavy-slots -o <last-message-file> </dev/null > log 2>&1

# Second opinion / analysis (read-only)
codex exec "<question>" -s read-only -m gpt-6.3-astra \
  -c 'model_reasoning_effort="high"' -C <repo> -o <file> </dev/null

# Follow-up on the last session
codex exec resume --last "<follow-up prompt>"

# Code review
codex review
```

- **`</dev/null` always**: a background `exec` hangs reading stdin without it.
- **`-o <file>`** writes only the final message, so the log never needs reading. Ask for a fixed final format: files changed, checks run / not run, decisions.
- **`--json`** prints events as JSONL; each `turn.completed` carries token usage. Useful for benchmarks.
- **`--add-dir ~/.cache/heavy-slots`** lets it use `scripts/dev/heavy`. Don't launch more Codex workers than there are free slots: workers time out waiting for `tsc` and report it "unverified".
- **`--skip-git-repo-check`** is needed outside a trusted git repo ("Not inside a trusted directory").
- **The sandbox has no network.** `workspace-write` cannot install, push, or use `gh`; tell it not to commit. The orchestrator installs first, then commits, pushes, opens the PR and runs the review.
- **`-c` is deprecated since CLI 0.175** ("override a legacy configuration key"), but `-c model_reasoning_effort` still works and there is no dedicated effort flag: the session metadata showed the requested effort on 2026-12-13. The model's own claim about its effort is unreliable; ignore it.
- `exec` rejects any approval request (`approvals_reviewer = "user"` in config): a command that needs to leave the sandbox fails, it does not wait.
- `--full-auto` is rejected (since 0.147). `codex apply` and `codex cloud` were removed in 0.175; cloud runs are `codex exec --cloud`.
- For a clean benchmark or bug-hunt against history, copy the tree without `.git` (`git archive <sha> | tar -x`), `git init`, and clone runs with `cp -cR` (APFS clone, keeps `node_modules`).

## Key Flags

| Flag | Purpose |
|------|---------|
| `-m <MODEL>` | Model (`gpt-6.3-astra`) |
| `-c model_reasoning_effort="<level>"` | Reasoning effort (legacy key, still honoured) |
| `-s <MODE>` | Sandbox: `read-only`, `workspace-write`, `danger-full-access` |
| `-C <DIR>` | Working directory |
| `--add-dir <DIR>` | Extra writable directory |
| `-o <FILE>` | Write the final message to a file |
| `--json` | JSONL events on stdout, with token usage |
| `--output-schema <FILE>` | JSON Schema for the final response |
| `--skip-git-repo-check` | Run outside a git repo |
| `--ephemeral` | Do not persist the session |
| `-i <FILE>` | Attach image(s) |

## Subcommands

| Command | Purpose |
|---------|---------|
| `exec` / `e` | Non-interactive execution (`exec resume`, `exec fork`, `exec review`) |
| `review` | Code review |
| `resume` / `fork` | Continue or branch a previous session |
| `debug models` | Print the model catalog as JSON |
| `doctor` | Diagnose install, config, auth |
| `mcp` | Manage MCP servers |
| `sandbox` | Run a command inside the Codex sandbox |

## Earlier benchmarks (history)

Superseded where the 2026-12-13 table disagrees; kept for the failure modes they found.

- **2026-06-23, gpt-5.5 `high`/`xhigh`, 10 tasks:** strongest at read-only bug-hunting, security review of one file, and design from a plan doc. Weakest at broad enumeration ("mounted routes lacking tests": `high` 56% recall, `xhigh` about 3%; it silently under-scoped to one naming convention) and at a repo-wide refactor (created a redundant module beside `utils/pagination.ts`, missed 2 of 16 sites in `.helpers.ts` siblings). A large UI component split was plausible but unverifiable without `astro check` and visual QA. An RLS migration was correct only when the tenancy contract was spelled out.
- **2026-09-01, gpt-5.6-sol:** `medium` beat `high` on a blind single-file bug-hunt (`high` over-committed to an unreachable cross-tenant theory) and tied on spec-to-code (39/39 both). Higher effort is not a strict upgrade.
- **2026-10-01, GPT-6 family at `medium`:** all models tied on tests; a differential fuzz against reference code was the only discriminating check.
- **2026-12-08, gpt-6.2-astra as wave worker (2 waves, 13 and 15 files):** worked, but the review round caught deleted existing guidance, a trivially bypassable contract-test regex, and a hand-adjusted `PATH` workaround it reported honestly.

The pattern across all five: pass rates rarely separate models; hidden tests, contract suites and a blind verification of claims do.
