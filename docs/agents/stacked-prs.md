# Native stacked PRs (trial)

## What a native stack is

A native stack is a chain of pull requests that GitHub knows about as one unit. Each PR is based on the branch of the PR below it, and the bottom PR is based on `main`. GitHub stores the stack as an object, shows it on every PR in the chain, and merges it as a unit. It is different from two PRs that merely have chained base branches.

## CI on a sibling-based PR

`.github/workflows/ci.yml` triggers on `pull_request: branches: [main]`. A plain PR whose base is a sibling branch therefore gets no CI. To run CI for such a branch, dispatch it by hand:

```bash
gh workflow run CI --ref <branch>
```

Whether a native stack changes this is what the trial measures. GitHub documents that checks triggered by pull requests on the default branch run for every PR in a stack, not just the bottom one.

## Commands used in the trial

The `gh stack` extension (github/gh-stack) creates and submits a stack. `--remote origin` is needed when the clone has several remotes:

```bash
gh stack init docs/native-stacks-trial-1 docs/native-stacks-trial-2   # adopt two branches, bottom to top
gh stack submit --auto --open --remote origin                           # push, open ready PRs, register the stack
gh stack view                                                         # show the stack and PR status
gh stack sync                                                         # fetch, cascade-rebase, push, re-link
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

Merge-queue behaviour for a stack has not been observed yet; wave PRs stay based on `main` until it is.
