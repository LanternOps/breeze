# Handoff, round 2: Network Proxy says what the device did

PR #15520, https://github.com/LanternOps/breeze/pull/15520, tip `f74f1fc7bb`. All 9 points are done. `tunnels.ts` and `tunnelWs.ts` are not edited. Not merged.

## Checks

| Check | Result |
|---|---|
| API contract and tunnel tests | 306 files, 10660 passed, 3 skipped. The run before lost one worker to lack of memory (305 of 306 files, no failed test, file not identified); the repeat was complete |
| Integration files that mention `tunnel_sessions` | 10 files, 173 passed |
| Web lib, locale, i18n and remote tests | 168 files, 3182 passed, 1 todo |
| Web lint | clean |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck was killed for lack of memory, with the heap size CI uses. Web and docs typechecks passed |
| API typecheck in parts | source half clean; the 5 changed API test files clean |

After these runs only dependency bumps came from `main`. On the last commit the tunnel tests (1010) and the web remote and locale tests (1943) passed again.

**Seen red first:** 24 server tests and 6 page tests. Taking `signal` out of the dispatch call turns one test red in each mode. The two new integration cases, and the page tests for a failed or endless close and for leaving during a port change, were not seen red.

**Refused calls:** none.

## Not verified

Full API typecheck, full API and web unit suites (CI; results not looked at). Real agent, device, CDN and browsers other than Chromium. Docs build. Translations by native speakers. No independent review of this round.

## Decisions for the owner

1. **A request beside the first page sends no new cookie while the claim is there**, until the cookie is half used up. Otherwise a late answer could bring the claim back. Two older tests that expect a refreshed cookie now ask as a page.
2. **The embedded frame's own ticket still clears the code** at the exchange, as "the page itself retries". A tab's ticket does not.
3. **Path mode shares one cookie** between frame and tab. A tab opened before the first page has answered ends the claim; that failure then shows only inside the frame. The same holds for a browser that keeps the cookie from the frame (path token only).
4. **Some plain-text 502 answers to a page remain**, among them "Bridge agent offline" from the check before the device is asked, and answers that cannot be read. A CDN replaces their text too. Recommendation: give them the same page in a follow-up.
5. **The allowlist refusal is recognised by its English text and 403**, because `POST /tunnels` sends no code. A code would be safer, but needs `tunnels.ts`.
6. **The page waits at most 2 seconds** for the old session to close before it opens the new one.
7. An untrusted certificate still ends the session for any request, as before.

## Private notes

None.

## Release note

Network Proxy: when a device's page does not open, Breeze now says why (no answer, connection refused, switched off or no route, no secure connection, not a web page, too slow, connection closed) and offers Try again and, where it helps, port 80 or 443.
