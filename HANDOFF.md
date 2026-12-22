# Handoff: copying a file onto itself (task A)

PR #15035, branch `fix/file-copy-same-file`, `Refs #14922`. Goes in before #15032.

## Verdict per point

| Point | Verdict |
|---|---|
| 1. Agent copy: same file, other spelling, symbolic link, hard link, also inside a folder copy | Done. Compared on the open files before anything is truncated; the content stays. The containment checks and their order are as before. |
| 1. Agent move | Done. A file moved onto itself stays and the answer is a refusal, not "done". A rename that only changes case still works. |
| 2. API copy and move | Done. An item whose destination is its source is refused before a command is sent, with the code `same_path`; the other items run. |
| 3. Release note | Done, one line. |

## Checks

- Go: new cases red first (the source was empty), then green. `gofmt`, `GOOS=windows go vet`, `golangci-lint` clean.
- Go package `internal/remote/tools`: 11 of 12 runs passed. One run failed while other suites ran; its test name was not captured and it did not come back.
- API: 18 tests red first, then green; the system tools suite passes.
- `pnpm pre-pr`: 57 passed. The API typecheck did not finish (killed for lack of memory), so CI has to show it.

## Not verified

- The two tests for names that differ only in case are skipped on Linux. They need a file system that ignores case.
- Nothing was run on a real Windows or macOS device.

## Decisions for the owner

- The API ignores case for Windows and macOS, as asked. So a move through this route that only changes the case of a name is refused, although the agent itself would do it. Keep it, or let the API pass a case-only move on?
- A folder copy stops at the first file that is the same file as its destination. The files before it are copied.

One private note for the orchestrator.
