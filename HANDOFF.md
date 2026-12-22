# Handoff: wave #12356 (W2b of #12350), move DesktopViewer into the shared package

- **PR:** #14943, https://github.com/LanternOps/breeze/pull/14943 (open, base `main`, not merged; the orchestrator holds the merge)
- **Branch:** `feature/12350-browser-remote-desktop/wave-12356`, tip `66252cd402`
- The premise held: W1 and W2a are on `main`, and `DesktopViewer` already used a `RemoteDesktopHost`.

## Answers to the brief

1. **`devicePrefs.ts` split.** The pure part and its tests are in the package. The Tauri store is `apps/viewer/src/lib/tauriPrefsStore.ts`. The package guard now follows imports by path. A real file re-exporting the viewer's store under another name made it fail with three lines, the last naming `@tauri-apps/plugin-store`. The same case is a permanent test.
2. **Three untested host calls.** One test each, committed before the move. Each was seen failing with its call removed, before and again after the move.
3. **Rename** to `onWindowClosing`: one separate commit. The guard against Tauri's own function stays and was seen failing with that listener added.
4. **Smoke checklist** corrected in the plan. The W5c task also uses the new member name.

Commit order is as asked, then the plan correction, the review fixes and a merge of `main`.

## Proof

- **Renames:** the pure move commit has 25 files, all 100 %. Over the whole branch there are 27 renames, 12 at 100 %. The PR body lists them.
- **Tests:** viewer plus package 1124 before, 1140 after. The 16 more are 3 host calls, 8 import guard and 5 contract tests.
- **Viewer build, `main` against the branch:** CSS byte-identical, same chunk list, 9 of 10 files byte-identical, main JS chunk +52 bytes (375,211 to 375,263). Unminified, the line sets differ only in path comments, the rename, chunk index numbers and a second copy of the one-line `defaultLog` helper. Line order was not compared.
- `apps/viewer/src-tauri` and `apps/viewer/package.json` are unchanged. `pnpm-lock.yaml` changes only in the package's importer.

## Checks

| Check | Result |
|---|---|
| `apps/viewer` vitest and `tsc --noEmit` | 11 files, 129 passed; clean |
| `packages/remote-desktop-ui` vitest and `tsc --noEmit` | 66 files, 1011 passed; clean |
| `apps/api` `desktopWs_inputSchema.test.ts` | 15 passed |
| `node --test`: `ci-area-gating`, `classify-pr-paths`, `queue-selection`, `ci-gate` | 241, 192, 124 and 277 passed |
| `pnpm pre-pr` | 60 passed, 1 failed: `typecheck @breeze/api` ran out of memory, so it has no result |

`pre-pr` started before the last test-only commit and before the merge of two documentation commits from `main`. The two suites, their typechecks, the build and `ci-area-gating` ran again after both.

## Seen red

- The three host-call tests, with the call removed.
- The import guard: on the real control file, and its `.mts` and `import.meta.glob` cases without the review fixes.
- The Tauri close-listener guard, with that listener added.
- The contract test, with seven separate changes to the component and its helpers. For "a failed preferences read throws", the run fails on an unhandled rejection, not on an assertion.
- `ci-area-gating`: it listed the API test's old read of `apps/viewer/src`. The list was updated.

## Review

In-session reviewer subagent: no correctness bug, no blocker, five low-severity points. Three import guard gaps were fixed. One was left (production code reaching dev dependencies through `__tests__`; Tauri is still refused there). Of the outdated test comments, one was fixed and the rest left. The summary is a comment on the PR. `@strix-security review` was posted after the last push.

## Refused calls

None.

## Not verified

- The native smoke on Windows, macOS and Linux. The corrected checklist is in the PR body, unticked.
- The API typecheck, the whole API unit suite, the whole web suite and the integration suites: left to CI. CI results were not read.

## Decisions for the owner

1. **`@types/react` and `@types/react-dom`** are dev dependencies of the package, although the plan does not list them. Its typecheck cannot read React without them. No new version is resolved.
2. **`classify-pr-paths.sh` still runs the API area for `apps/viewer/src/**`.** No API test reads that folder now, so the rule could go. It was left because it only runs more than needed.
3. **The guard refuses `workspace:` dependencies in the package.** A later wave that needs one must decide this in the guard first.
4. **Outdated comments** in some moved tests ("no React harness") were left to keep the renames pure. W2c could clean them up.
