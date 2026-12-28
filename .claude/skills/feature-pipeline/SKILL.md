---
name: feature-pipeline
description: Use when processing the Breeze feature backlog — triaging open enhancement issues into tracks, delegating spec and plan authoring to subagents, gating on the maintainer's approvals, and handing approved plans to feature-lifecycle + issue-fixer for implementation. Triggers on "run the feature pipeline", "triage feature issues", "spec out the backlog", "process feature work".
---

# Breeze Feature Pipeline

Turns open feature issues into shipped code through four gated stages, with all
authoring **delegated to subagents** — the orchestrating session only triages,
dispatches, consolidates, and gates. Repo: `LanternOps/breeze`.

```
TRIAGE ──▶ track:fast ─────────────────────────────▶ issue-fixer ▶ PR
      ├──▶ track:plan ──────────▶ PLAN ─▶ approve ─▶ issue-fixer ▶ PR
      ├──▶ track:spec ─▶ SPEC ─▶ approve ─▶ PLAN ─▶ approve ─▶ feature-lifecycle waves ▶ issue-fixer ▶ PR(s)
      └──▶ needs-decision ─▶ decision ask ─▶ maintainer answers ─▶ re-triage
```

## Labels (state lives on GitHub)

Track labels (exactly one after triage): `track:fast`, `track:plan`,
`track:spec`, `needs-decision`. Stage labels added as work progresses:
`spec-drafted`, `spec-approved`, `plan-drafted`, `plan-approved`. Approval
labels are applied only after the maintainer approves (an issue comment or an
answer to the run's decision ask) — never self-applied by an authoring agent.

Create missing labels idempotently:
```bash
for l in "track:fast|0e8a16" "track:plan|1d76db" "track:spec|5319e7" \
         "needs-decision|d93f0b" "spec-drafted|c5def5" "spec-approved|0052cc" \
         "plan-drafted|fbca04" "plan-approved|006b75"; do
  gh label create "${l%%|*}" --repo LanternOps/breeze --color "${l##*|}" 2>/dev/null || true
done
```

## Stage 1 — Triage (batch, cheap)

Fan out Explore subagents over unlabeled/new `enhancement` issues (~20–25 per
agent) with the rubric: FAST-TRACK (small, self-specifying) / PLAN-ONLY (clear
what, non-trivial how) / SPEC-FIRST (open product/UX/scope decisions — list
them) / DECISION-NEEDED (blocked on a maintainer-only call) / CLOSE-CANDIDATE
(possibly shipped or dup — evidence only, verify against `origin/main` before
acting; never close community issues, per `github-issues`). Consolidate,
apply track labels, note clusters (one spec can cover a cluster — link the
members in a comment on the anchor issue).

## Stage 2 — Spec (delegated, WIP-limited)

For each `track:spec` issue (WIP limit: ≤3 specs in flight), dispatch ONE
general-purpose subagent per feature/cluster:

- Inputs in the prompt: issue number(s), full issue text or pointer, the repo
  contracts that bind the design (partner-wide-first for config tables, RLS
  shapes, cascade registration — quote the relevant CLAUDE.md sections), and
  the spec template below.
- The agent reads the relevant code, drafts the spec at
  `docs/superpowers/specs/<area>/<YYYY-MM-DD>-<slug>-spec.md`, and — because a
  new feature is consequential — runs the **advisor quorum**: form a position,
  then `codex exec` (read-only, `xhigh`, per `delegating-to-codex`) for an
  independent take; disagreements are surfaced in the spec's Open Decisions,
  not silently resolved.
- Spec template sections: Problem / Users & scope (partner vs org!) / Proposed
  design / Tenancy & data model impact / Out of scope / **Open Decisions**
  (numbered, each with options + a recommendation) / Test & rollout notes.
- The agent posts a ≤300-word summary comment on the issue ending with the
  numbered Open Decisions, adds `spec-drafted`, and commits the spec doc on a
  `spec/<issue>-<slug>` branch (PR optional — small doc PRs never block).
- **Verify the subagent's work**: spec file exists on the branch, comment
  landed, label applied. Never take "done" at face value.

## Gate A — Spec approval (maintainer)

Batch every drafted spec's Open Decisions into ONE decision ask for the
maintainer (the end-of-run summary, plus a local handoff file if you keep
one): issue #, spec path, decisions with recommendations, exact next step. The
maintainer answers there or on the issue. On approval: apply `spec-approved`, fold answers back
into the spec doc.

## Stage 3 — Plan (delegated)

For `spec-approved` and `track:plan` issues (WIP ≤3): dispatch a subagent that
follows `writing-plans` to produce
`docs/superpowers/plans/<area>/<YYYY-MM-DD>-<slug>.md` with explicit waves,
each wave independently shippable. Plans must call out: migrations + RLS shape
+ all four cascade/export registration lists, CI traps (stacked PRs get no CI;
integration suites don't run locally via `pnpm test`). Apply `plan-drafted`,
comment the wave list on the issue. `track:plan` items skip Gate A; their plan
comment IS the approval ask.

## Gate B — Plan approval → registration

On the maintainer's approval: apply `plan-approved`, then follow `feature-lifecycle` —
`register_feature` with the waves, `tracking_issue:` line in the plan
frontmatter. Multi-wave features get sub-issues automatically.

## Stage 4 — Implement

**REQUIRED SUB-SKILL:** use `feature-delivery` (project skill) from here on —
preflight, `claude-dispatch` fan-out, watch, the merge gate, and recording. It
owns everything after Gate B.

## Session cadence

A pipeline run = one invocation of this skill: (1) re-triage anything new,
(2) advance every item whose gate has cleared, (3) dispatch up to the WIP
limits, (4) end with ONE consolidated decision ask listing every
pending decision and the exact resume command ("run the feature pipeline").
Never block mid-run on a question; batch them.

## Defers to
- `gh-queue` — overall backlog manager; this skill owns only the feature track.
- `github-issues` — etiquette, close rules.
- `writing-plans`, `feature-lifecycle`, `issue-fixer` agent — as wired above.
- `delegating-to-codex` — quorum mechanics.
