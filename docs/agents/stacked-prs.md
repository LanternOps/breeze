# Native stacked PRs

## What a native stack is

A native stack is a chain of pull requests that GitHub knows about as one unit. Each PR is based on the branch of the PR below it, and the bottom PR is based on `main`. GitHub stores the stack as an object, shows it on every PR in the chain, and merges it as a unit. It is different from two PRs that merely have chained base branches.

## CI on a sibling-based PR

`.github/workflows/ci.yml` triggers on `pull_request: branches: [main]`. A plain PR whose base is a sibling branch therefore gets no CI. To run CI for such a branch, dispatch it by hand:

```bash
gh workflow run CI --ref <branch>
```

A native stack does change this: CI ran on the upper layer without a dispatch (see below). GitHub documents that checks triggered by pull requests on the default branch run for every PR in a stack, not just the bottom one.

## Commands used in the trial

The `gh stack` extension (github/gh-stack) creates and submits a stack. `--remote origin` is needed when the clone has several remotes:

```bash
gh stack init docs/native-stacks-trial-1 docs/native-stacks-trial-2   # adopt two branches, bottom to top
gh stack submit --auto --open --remote origin                           # push, open ready PRs, register the stack
gh stack view                                                         # show the stack and PR status
gh stack sync                                                         # fetch, cascade-rebase, push, re-link
gh stack merge <top-pr> --yes                                         # enqueue every layer; the queue ignores the merge method
```

## What GitHub documents about merging

- Merging the top PR lands every layer below it in one operation.
- A mid-stack PR cannot be merged on its own.
- In the merge queue, ejecting one PR removes every PR above it.
- Merging a stack through the API needs the asynchronous merge API.
- Every branch in a stack must live in the same repository (no forks).

## Observed on this repository (2026-12-08)

- `CI`, `CI Gate` and `CI Success` ran on the second layer (base is a sibling branch) on the `pull_request` event without a manual dispatch. The `CI` run on that layer was 48171926923.
- `gh stack submit` needs `--remote origin` in a clone with several remotes.
- After a push to a lower layer, the upper layer shows as needing a rebase. `gh stack sync` rebases and force-pushes every layer (the bottom layer is rebased onto current `main`) and re-runs CI on each.
- Editing a PR title or body right after creation cancelled the in-flight CI run and left a cancelled `CI Success` in the rollup until the next run finished.

## Merge queue, observed 2026-12-08

- `gh stack merge 13628 --yes --squash` at 2026-12-08T22:25:29Z. The base branch uses a merge queue, so the merge method was ignored: "Added #13627, #13628 to the merge queue for main". A plain `gh pr merge` was not tried.
- The stack entered the queue as two entries (positions 1 and 2), one per PR, both enqueued at 22:25:32Z.
- Each entry got its own merge group and its own `CI` run on the `merge_group` event, started two seconds apart and run in parallel (48176277448 for `gh-readonly-queue/main/pr-13627-...`, 48176281219 for `gh-readonly-queue/main/pr-13628-...`). Both succeeded in about 6.3 minutes (docs-only entries). `CI Gate` and the queue janitor also ran per entry.
- Both PRs were marked merged at the same second, 22:32:39Z, about 7 minutes after enqueue.
- `main` received one squash commit per layer, in stack order: `fa5bae1146` (#13627) then `3986c1b965` (#13628).
- Consequence: a stack saves no merge-group CI runs (one run per layer, in parallel). What it gives is CI on upper layers before the lower ones merge, and all layers landing together.

Not yet observed: a layer failing in the queue, a stack with code changes, a stack larger than the queue's group size, merging only the lower layers. Until one code stack has gone through, wave PRs stay based on `main`.
