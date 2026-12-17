---
name: delegating-to-gemini
description: Use when you need to delegate a task to Google Gemini 4 (Neon, Hydrogen, Carbon) through the Antigravity CLI (`agy`) for a bug-hunt, a second opinion from a non-OpenAI / non-Anthropic model, analysis, or sandboxed implementation work. Triggers on "delegate to gemini", "use gemini", "use antigravity", "agy", "run with neon", "second opinion from gemini", or any mention of using the Antigravity CLI for task execution.
---

# Delegating Tasks to Gemini via the Antigravity CLI (`agy`)

**Verdict (maintainer decision, 2026-12-15): not for routine use.** Read-only tasks were measured on 2026-12-15 (CLI 1.5.31): the same findings as Codex, slower, at many times the tokens, on a quota that one batch exhausted. The benchmark was stopped there; the write tasks and the plan review were **never run**. Codex stays the worker and the second opinion (`delegating-to-codex`). Use this skill when Gemini is asked for by name, or when Codex is unavailable.

## Model

`agy models` (2026-12-15) lists three Gemini 4 families. The effort is part of the model id.

| Family | Ids | What Google says it is for |
|---|---|---|
| Neon | `gemini-4-neon-{low,medium,high,xhigh}` | Top of the selector, default for new conversations, 512K context. Paid Pro / Ultra only |
| Hydrogen | `gemini-4-hydrogen-{low,medium,high,xhigh}` | "Fast, everyday coding and maintenance"; on every plan |
| Carbon | `gemini-4-carbon-{low,medium,high}` | No tagline from Google; paid Pro / Ultra only |

| Use | Model |
|---|---|
| Bug-hunt or analysis of a named file | `gemini-4-hydrogen-medium` |
| Second opinion where the extra depth is wanted | `gemini-4-neon-medium` |
| Anything on Carbon | avoid: see the table below |

- **Quota is the binding limit, not quality.** On the paid personal plan tested, one five-hour window was used up by 8 completed read-only runs plus 5 cut off part-way (about 24 M tokens counting cached input; Carbon `high` was about half of that). That one window was 26% of the weekly limit. A 429 (`RESOURCE_EXHAUSTED`, "Individual quota reached") ends a run mid-task with an empty `response`.
- Check before and after: `agy usage` prints the five-hour and weekly percentages. The five-hour window starts at first use.
- `Orchestrator (Neon|Carbon|Argon)` ids pair a planner with a Hydrogen executor. Not benchmarked.
- `agy` also serves `claude-opus-5-5-*` and `claude-sonnet-5-5-*` on a separate "Claude and GPT models" quota. Not a reason to use it from Claude Code.
- `--model gemini-4-neon --effort low` was accepted by the CLI but the run hit the quota error before a model answered, so whether `--effort` overrides the id suffix is **not checked**. Use the suffixed ids.

## What to delegate: benchmarked 2026-12-15

Same tasks, same prompts (verbatim), same base tree as the Codex benchmark of 2026-12-13: a history-free copy of main from before the fixes, so later fixes are ground truth. One run per cell. "Tokens" = `input_tokens + cache_read_tokens` from `--output-format json` (agy reports them separately; Codex's input figure includes cached).

| Task | Neon medium | Neon high | Carbon high | Hydrogen medium | Codex 6.3 Astra medium (12-13) |
|---|---|---|---|---|---|
| Bug-hunt A, a known bug fixed after the snapshot | found, PRIMARY (173 s, 0.94 M) | found, PRIMARY (301 s, 2.2 M) | found, PRIMARY (656 s, 8.4 M) | found, PRIMARY (92 s, 0.54 M) | found, PRIMARY (30 s, 0.14 M) |
| Bug-hunt B, a known bug fixed after the snapshot | found, 2nd (186 s, 0.96 M) | found, 3rd (412 s, 2.5 M) | cut off by quota at 472 s, 3.8 M | found, 2nd (98 s, 0.55 M) | found, 2nd (32 s, 0.16 M) |
| Enumeration: every schema table with an `org_id` column (527) | 527/527, no extras (84 s, 0.19 M) | cut off by quota | cut off by quota | cut off by quota | 527/527 (75 s, 0.10 M) |

Neon `xhigh` on bug-hunt B was cut off by quota at 335 s and 3.6 M tokens with no answer.

**What this says:**

- **Same findings as Codex, at far higher cost on the bug-hunts:** 4 to 58 times the tokens and 3 to 22 times the wall-clock (the enumeration was about twice the tokens in the same time). Every completed Gemini run found the known bug at the rank Codex gave it (Neon `high` ranked bug B one place lower). Nothing here shows Gemini finding more.
- **Hydrogen `medium` is the efficient config.** It matched Neon `medium` on both bug-hunts in about half the time and tokens.
- **Effort and the Carbon family buy nothing measurable on a scoped read.** Neon `high` used 2.3 to 2.6 times the tokens of `medium` for the same or a lower rank. Carbon `high` took 11 minutes and 8.4 M tokens for the answer Hydrogen gave in 92 s.
- **Its PRIMARY on bug-hunt B was the same finding most Codex configs led with**, so a Gemini run is not shown to be an independent reviewer either. That finding itself was never adjudicated.
- Every finding was labelled `verified`; none of the labels was checked.

**Not measured (benchmark stopped by decision, not by a result):** all five write tasks (new org-scoped table, a web fix, an API fix, a docs change, a helper dedupe), the plan second opinion, Neon `low` / `xhigh`, Carbon `low` / `medium`, Hydrogen `low` / `high` / `xhigh`, Orchestrator ids, dollar cost (cached-token price not found), visual UI work.

**One-line rule:** do not reach for Gemini by default. When it is asked for: `gemini-4-hydrogen-medium` for a scoped bug-hunt, `gemini-4-neon-medium` when depth is wanted, one or two runs at a time, and check `agy usage` first. Codex `gpt-6.3-astra` `medium` did the same read tasks faster and for fewer tokens.

## Running it

There is no `-C`: `cd` into the tree first. Headless mode cannot prompt, so permissions must be set on the command line.

```bash
# Read-only analysis / second opinion: sandbox on, every write denied (tool and shell)
cd <repo> && agy -p "$(cat prompt.md)" --model gemini-4-hydrogen-medium --sandbox \
  --settings '{"toolPermission":"proceed-in-sandbox","agentMode":"","permissions":{"deny":["write_file(*)"]}}' \
  --output-format json --print-timeout 1800s </dev/null > out.json 2> out.err

# Implementation in a prepared worktree (orchestrator ran `pnpm install` first)
cd <worktree> && agy -p "$(cat prompt.md)" --model gemini-4-neon-medium --sandbox --mode accept-edits \
  --settings '{"toolPermission":"proceed-in-sandbox"}' \
  --output-format json --print-timeout 5400s </dev/null > out.json 2> out.err

# Follow-up on the same conversation (id is in the JSON)
agy -p "<follow-up>" --conversation <conversation_id> --model <same> ... --output-format json </dev/null
```

- **Never use `--dangerously-skip-permissions`, with or without `--sandbox`.** Tested: with both flags a run wrote a file in `$HOME`, wrote outside the workspace and reached the network. The flag approves every "run this outside the sandbox" request.
- **What the two recipes above confine (tested):** no network (`curl` cannot resolve), `$HOME` outside the workspace not writable, `~/.ssh` not readable. Still writable: the workspace, temp directories (`/private/tmp`, so do not keep sibling run trees there) and `~/.cache/heavy-slots` (so `scripts/dev/heavy` works). The read-only recipe also blocks shell writes inside the workspace.
- **Without `toolPermission: proceed-in-sandbox` every shell command is auto-denied** and the run ends with an empty `response` and a `denied_actions` list.
- **Read `out.json`, not the log:** `status` (`SUCCESS` / `ERROR`), `response` (the final message), `usage` (`input_tokens`, `cache_read_tokens`, `output_tokens`, `thinking_tokens`), `denied_actions`, `conversation_id`. Exit code was 3 on a quota error. A `SUCCESS` with an empty `response` means a denied action: check `denied_actions`.
- **`--json-schema '<schema>'`** adds a parsed `structured_output` to the JSON (tested).
- **It reads `AGENTS.md` / `GEMINI.md`** from the working directory up to the repo root. Each rules file is capped at 24,000 bytes and truncated beyond that (bundled agy docs; main's `AGENTS.md` was 12,294 bytes on 2026-12-16).
- **The sandbox has no network**: it cannot install, push or use `gh`; tell it not to commit. The orchestrator installs first, then commits, pushes, opens the PR and runs the review.
- Ask for a fixed final format (files changed, checks run / not run, decisions) and a word limit: responses link every `file:line` as a `file://` URL, which inflates them.
- For a clean benchmark or bug-hunt against history, copy the tree without `.git` (`git archive <sha> | tar -x`), `git init`, and clone runs with `cp -cR`. Keep the trees under `$HOME`, not `/private/tmp`.

## Key Flags

| Flag | Purpose |
|------|---------|
| `-p "<prompt>"` | Headless: one prompt, print the response |
| `--model <id>` | Model with effort suffix (`agy models` lists them) |
| `--sandbox` | Terminal sandbox (macOS Seatbelt): no network, writes limited to workspace, temp, build caches |
| `--mode accept-edits` | Auto-approve workspace file edits |
| `--settings '<json>'` | Session-only `settings.json` overrides (`toolPermission`, `permissions.allow/deny`) |
| `--output-format json` | One JSON object with response and token usage (`stream-json` for events) |
| `--print-timeout <dur>` | Time limit for the turn (default: none) |
| `--json-schema <schema>` | Enforce structured output |
| `--conversation <id>` / `-c` | Resume a conversation by id / the most recent one |
| `--add-dir <dir>` | Add a directory to the workspace |

Permission rules are `action(target)`: `command(<prefix>)`, `read_file(<path>)`, `write_file(<path>)`, `read_url(<domain>)`, `mcp(<server/tool>)`; deny beats ask beats allow. A `read_url` allow also opens that domain to sandboxed commands.

## Subcommands

| Command | Purpose |
|---------|---------|
| `agy models` | List model ids |
| `agy usage` | Five-hour and weekly quota remaining |
| `agy conversations` | List, clean, compact saved conversations |
| `agy changelog` | Release notes |
| `agy mcp` / `agy plugin` | Manage MCP servers / plugins |
| `agy login --status` | Exit 0 if signed in |

Docs: every page has a Markdown mirror, e.g. `https://antigravity.google/docs/cli/reference.md`, `/docs/permissions.md`, `/docs/sandbox.md`, `/docs/models.md`.
