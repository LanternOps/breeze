---
name: feature-lifecycle
description: Use when starting, resuming, or finishing feature work tracked as a GitHub feature issue with wave sub-issues — after writing-plans completes (register the feature), when beginning a wave in a worktree (start_wave), when a wave lands (complete_wave + Closes #N in the PR), or when any session needs current feature state (get_feature_status). Requires the feature-lifecycle MCP server.
---

# Feature Lifecycle Tracking

State lives in GitHub: one parent issue per feature (label `feature`), one
sub-issue per wave. The plan markdown is secondary — never trust it for
current state; call `get_feature_status` instead.

**A wave's status is its issue state, and nothing else.** `waveStatus` reads
two signals: the sub-issue is closed (→ `done`, or `cancelled` when the close
reason is "not planned"), or it carries the `in-progress` label (→
`in_progress`). Everything else is `open`. So a status written into a title
suffix or a `**Status:** ...` line — `[merged]`, `[partial]`, `[done]` — is
invisible to `get_feature_status` and to the dashboard board, which will report
the wave as untouched no matter how clearly the prose says otherwise. Write
prose for humans if you like, but only the verbs below change status.

## Setup

The `feature-lifecycle` MCP server is not vendored in this repo. Register it in
your Claude Code MCP config under the name `feature-lifecycle`, with
`GITHUB_TOKEN` (Issues read/write on the repo) and, optionally,
`FEATURE_LIFECYCLE_DEFAULT_REPO=owner/repo` so tools can omit `repo`. Its verbs
then appear as `mcp__feature-lifecycle__<verb>`.

## Before there is a plan — the roadmap

Ideas live as GitHub issues labeled `roadmap`, carrying exactly one
`status:idea|considering|ready`, exactly one `priority:p0..p3`, and any number
of `category:<slug>` labels.

- Capture an idea: `add_roadmap_item` with `{repo, title, body, priority, categories}`.
- Survey what's live: `list_roadmap` (accepts `repos: []` to span several).
- Move it along: `update_roadmap_item` with `{item_ref, status, priority, add_categories}`.
- Drop it: `decline_roadmap_item` with a reason — it closes as not-planned.

`status:ready` means "decided, ready to be planned". It does NOT mean promoted
(the item stays on the roadmap while the plan is written), and it does NOT mean
startable — see blockers below.

### Signals the tools report but never write

`list_roadmap` and `get_roadmap_item` also return `blocked_by` and `effort`,
read off `blocked:*` and `effort:*`. The tools surface these and never create,
validate, or change them — set them in the GitHub UI. The blocker vocabulary is
the repo's own; an unrecognized reason is passed through, not dropped.

**A non-empty `blocked_by` means decided but NOT startable.** `status:ready` +
`blocked:plan` is the expected state of a decided item still awaiting its plan
doc, not a contradiction — so filtering `status:ready` alone will hand you work
nobody can start. The one genuinely incoherent pair is `status:ready` +
`blocked:decision`: it says the decision is both made and outstanding.

### Labels are claims; documents are facts

Authoring labels (`spec-drafted`, `spec-approved`, `plan-drafted`,
`plan-approved`) are *declared* state — true only while someone remembers to
keep them true, and observed to drift from the docs on disk in both directions.
Before acting on one, check for the artifact: a plan or spec doc merged on the
default branch. When label and repo disagree, **the artifact wins** — then fix
the label.

This is why `get_feature_status` exists and why the rule below says to call it
before reading the plan doc: the same principle, one stage later.

## When planning finishes (end of writing-plans)

1. Read the finished plan doc yourself and extract the waves: one entry per
   implementation wave/phase, keys `W01, W02, …` in execution order. YOU parse
   the doc — the server never does.
2. If this work started as a roadmap item, call `promote_to_feature` with
   `{item_ref, slug, plan_path, spec_path, waves: [{key, title}]}` — it relabels
   that SAME issue, so the feature ref is the roadmap item's own
   `owner/repo#123` and all its discussion comes along. Otherwise call
   `register_feature` with `{repo, title, slug, plan_path, spec_path, waves}`.
   Use `dry_run: true` first if unsure the wave split is right.
3. Add ONE line to the plan doc frontmatter (create frontmatter if absent):
   `tracking_issue: owner/repo#<parent>`. Do not write per-wave numbers into
   the doc — the sub-issues are the source of truth.

## Registering work that is already finished

Registering a feature retroactively — the plan ran, some waves already landed,
and only now is it being tracked — is the case that most often gets recorded
wrong, because `register_feature` and `promote_to_feature` create **every** wave
open. They have no "this one is already done" input, by design: completion is
recorded by the same verb whether it happened a minute or a year ago.

1. Register or promote as usual, with the full wave list.
2. For every wave that already landed, call `complete_wave` with its merge
   commit or PR — `{feature_ref, wave_ref, commit | pr, notes}`. This is the
   step that is easy to skip and the only one that makes the board true.
3. Then delete any status wording you put in the titles: once the issue is
   closed, `W03: … [merged]` is a second copy of the truth, free to rot.

**There is no partial state.** The vocabulary is open / in_progress / done /
cancelled, so a wave that is half-built has two honest options — pick one:

- It is actively being finished: `start_wave` with the branch (→ `in_progress`).
- It is not being worked right now: leave it `open`, and if the delivered part
  is worth recording as complete, split it — `add_wave` for the remainder, then
  `complete_wave` the original. Do not close a wave whose remainder still
  matters; a closed wave is done, and the board offers no asterisk.

`complete_wave` closes the sub-issue outright. If follow-ups remain, say so in
`notes` and track them somewhere that stays open — a closed wave reads as
finished to every consumer.

## When starting a wave

1. `get_feature_status` — confirm the wave you're about to start is the
   suggested `next_wave` (or know why you're deviating).
2. Create the branch/worktree named `feature/<parent#>-<slug>/wave-<subissue#>`
   (issue numbers, never wave ordinals).
3. `start_wave` with `{ feature_ref, wave_ref, branch }`.

## While implementing

- PR bodies MUST contain `Closes #<sub-issue-number>` — GitHub then closes
  the wave automatically on merge.

## When a wave lands

- Merged via PR with a `Closes` line: nothing to do (auto-closed). Verify
  with `get_feature_status`.
- Direct commit to the default branch (no PR): call `complete_wave` with
  `{ feature_ref, wave_ref, commit: "<sha>", notes }`.
- PR merged but the `Closes` line was forgotten: call `complete_wave` with
  `{ feature_ref, wave_ref, pr: <number> }`.

## When resuming work in ANY session

Call `get_feature_status` FIRST — before reading the plan doc. The doc tells
you intent; the status tells you reality.

## When plans change

- New wave discovered mid-flight: `add_wave` (key auto-assigned).
- Wave no longer needed: `cancel_wave` with the reason.
- All waves done: `close_feature` (it warns if waves are still open).
