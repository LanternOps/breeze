# Handoff, round 2: the flow record (#14900, PR #15042)

Branch `feature/14884-shared-ui-parts/wave-14900`, tip `9370bceb90`, up to date with `main`. PR: https://github.com/LanternOps/breeze/pull/15042 (open). Only files in `apps/web/src/components/flows/` changed in this round.

## Verdict per point

1. **Facts beside the description: confirmed, fixed.** A `basis-full` element holds the paragraph with the `max-w-2xl`. Seen in Chromium at 375, 1280 and 1600 px with a short and a long description: the facts stand under it, no horizontal overflow.
2. **Failed `/config`: confirmed, fixed.** `configOk` false gives the error state with Retry; flows switched off still gives not found. The store reads `/config` once, also after a failure, so Retry sets its `loaded` back to false and calls `load()`. Tested on the real store; in Chromium, Retry then opened the flow.
3. **Navigation after the page was left: confirmed, fixed.** Tested for a closed page and for another flow shown in its place. The "deleted" toast still appears.
4. **Version of the delete: confirmed, fixed.** The version is kept when the question opens and sent on confirm. The refusal closes the question, shows the message and reads the flow again; asking again uses the version then on screen.
5. **Missing tests: added.** Run now without the permission on an enabled flow; 401 on a delete. Both pass on the old code, so each was proved by a mutation: without the action's permission, and without the 401 line, exactly one test fails.

Seen red before the fixes: 6 of 82 tests in the page's three files, covering points 1 to 4.

`FlowDetailPage.test.tsx` changed only in its store mock, which now also has `useFeaturesStore`. No assertion changed.

## Checks on the tip

| Check | Result |
|---|---|
| web flows + `EntityLink` + `shared/record` | 43 files, 700 passed |
| web guards, locales, i18n | 98 files, 1799 passed, 1 todo |
| `eslint src/components/flows` | clean |
| `pnpm pre-pr`, with the web typecheck | 57 passed, 0 failed, 0 skipped |

No reviewer subagent ran in this round. `@strix-security review` was posted after the last push; its result was not awaited. Refused calls: none.

## Not verified

- A real API or stack, and the end-to-end specs. The version refusal was tested with a mocked answer; the server's check was read in the code, not run.
- The whole web and API unit suites, the contract suite (no API change since round 1) and the integration suites: left to CI. CI was not awaited.

## Decisions for the owner

- The message for a version conflict on a delete is the existing shared one, which ends "review the changes before enabling". It fits a delete poorly. New words would need a key in 8 locales; left as it is.
- Retry sets `loaded` to false in the shared store, so other parts of the page that wait for `/config` also wait again for that moment. A `reload` in the store would be cleaner; the store is outside this page's files.
