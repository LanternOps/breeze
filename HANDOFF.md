# Handoff, round 3: Network Proxy says what the device did

PR #15520, https://github.com/LanternOps/breeze/pull/15520, tip `b5299a4ece`. All 3 points are done. `tunnels.ts` and `tunnelWs.ts` are not edited. Not merged.

## Checks

| Check | Result |
|---|---|
| API contract and tunnel tests | 306 files, 10669 passed, 3 skipped |
| Integration files that mention `tunnel_sessions` | 10 files, 173 passed |
| Web lib, locale, i18n and remote tests | 168 files, 3188 passed, 1 todo |
| Web lint | clean |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck was killed for lack of memory, with the heap size CI uses. Web and docs typechecks passed |
| API typecheck in parts | source half clean; the 5 API test files of this PR clean |
| e2e typecheck | no error in the changed spec |

These ran before the last merge of `main`. After it: tunnel tests 1019 passed, web remote and locale tests 1949 passed.

**Seen red first:** 7 server tests and 4 page tests (both scenarios of point 1, both of point 3). Four more page and server cases hold behaviour that was already right: a failed poll decides nothing, a new attempt decides again, an ended session is shown, a 403 stays a 403.

**e2e "Bridge agent offline":** the frame and both tab cases load a page, so they now expect 503, and the frame case the failure page and its policy. The spec was not run: it needs a full stack.

**Refused calls:** none.

## Not verified

The changed e2e spec, the full API typecheck, the full API and web unit suites (CI; results not looked at), a real agent, device or CDN, the docs build. No independent review of this round.

## Decisions for the owner

1. **A frame that reports no load within 40 seconds** counts as loaded, and the next poll decides. If its page then fails later still, only the frame shows it.
2. **Gate refusals with another status** (403, 404, 409, 410) stay plain text with their status: a CDN passes them on.
3. **An answer without a usable status** (host mode) got the failure page too. It was the last 502 text for a page there.
4. **Back from the new page:** when the browser restores the old page from its own copy, it reads its session again and shows that it ended. Small addition, needed because polls are ignored after a port switch.

## Private notes

None.

## Release note

Unchanged from round 2.
