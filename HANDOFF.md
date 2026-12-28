# Handoff, round 4: a bridge computer that is offline

PR #15520, https://github.com/LanternOps/breeze/pull/15520, tip `2d762b3514`. All 3 points are done. `tunnels.ts` and `remoteWsAuthorization.ts` are not edited. Not merged.

**Checks:** API tunnel tests 1025 passed; web lib, locale, i18n and remote tests 3190 passed, 1 todo; web lint clean. After the last merge of `main` the tunnel tests and the web remote and locale tests passed again. `pnpm pre-pr`: 60 passed, 1 failed, the API typecheck, killed for lack of memory; its source half and the 5 API test files of this PR are clean on their own. Seen red first: 3 server tests, 1 page test.

**Not verified:** the e2e spec (needs a full stack; it has a new case with the device row offline, because the old one covers only a row that still says online), the full API typecheck, a real agent. The contract and integration suites were not repeated in this round. CI results not looked at.

**Decisions for the owner**
1. "Connected" is hidden only next to the offline error, as asked. Next to another ticket refusal it can still show.
2. If the computer goes offline between the ticket and its use, the exchange itself still answers "Access denied" (outside `runTunnelRequestGates`, so not changed).
3. "Open in new tab" shows the same new text in its message.

**Private notes:** none. **Release note:** unchanged from round 2.
