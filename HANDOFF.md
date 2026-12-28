# Handoff: #15666 wave 1, the stored choice and the texts

PR: #15719, https://github.com/LanternOps/breeze/pull/15719 (ready, base `main`)
Branch: `feature/15666-schedule-script-from-run-dialog/wave-15667`

## For the other waves

**No name or type of the contract changed.** Behaviour to know:

1. **Wave 5, owner not chosen.** The draft's `owner` cannot say "one organization, none chosen yet" (the editor's `ownerUnset`). Do not write `orgId: ''`: `updateFlowPrefill` then answers `false` and stores nothing, also not the text. Pass the last known owner together with the new text. See decision 1.
2. **Wave 5, the person is not known yet.** With an empty user id every read gives null and deletes nothing, so an early call is safe. "Gone" may be shown only once the person is known.
3. **Wave 4.** `putFlowPrefill` also throws `FlowPrefillError` for a choice that the reader would refuse: a parameter that is a list, an object, null or not a finite number; an empty id; an empty `userId`. Unknown extra fields are left out silently.
4. `updateFlowPrefill` does not make the entry live longer: 24 hours count from `putFlowPrefill`.
5. **Waves 5 and 9.** `prefill.from` is fixed before the key exists. The link "Back to the page you came from" therefore leads to the list without `from=@<key>`, and only the browser's Back finds the ticks. If the link shall bring them back too, wave 5 or 9 adds the key to it.
6. `flowPrefillKeyOf` also reads `%40`, which `writeHashKeys` writes for `@`.
7. Two more constants are exported: `FLOW_PREFILL_STORAGE_PREFIX` and `FLOW_PREFILL_NAME_MAX`.

## What the plan asked for

| Asked | State |
|---|---|
| `lib/flowPrefill.ts` with the contract's names | done |
| The ten named tests, red first | done, with more cases (54 tests) |
| Prefix of its own, version field, prune on write | done; prune also drops entries of another person |
| Every field parsed on reading, name cut at 120 on writing | done; the cut never splits a character |
| Clearing with `registerLogoutHook`, person check on reading | done |
| `scriptSchedule.json` in 8 locales | done |
| `'scriptSchedule.json': 0` in seven baselines | done, below `restorePoints.json` |
| Untouched: `selectionHandoff.ts`, components, `flows.json`, `scripts.json`, `devices.json` | kept |

## Deviations

- The key generator is a copy of the one in `selectionHandoff.ts`, which does not export it and must not be touched.
- `putFlowPrefill` throws for an unreadable choice as well as for refused storage (point 3).
- No bold text in the notice: the contract gives plain texts.
- Turkish says "betik" for script, as `flows.json` does. The script picker says "komut dosyası" in most places.

## In a browser

Nothing to see in this wave.

## Release note

None (no visible change).

## Review

Review run: in-session reviewer subagent. Four findings:

| Finding | Result |
|---|---|
| A change that the reader refuses was stored, and the next read deleted the whole entry | fixed, test seen red |
| `//<own host>/…` was kept as `from` | fixed, tests seen red |
| New baseline lines stood between a comment and its line | fixed |
| Abandoned entries can fill the storage | not changed, decision 2 |

## Checks

On `6ceac1f13a`, which contains `origin/main` as of the last push:

| Check | Result |
|---|---|
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped; ESLint and typecheck of `@breeze/web` included. The API typecheck was not selected, because no API file changed |
| `npx vitest run src/lib/flowPrefill.test.ts src/lib/i18n src/lib/__tests__` in `apps/web` | 79 files, 1297 passed, 1 todo |
| `src/lib/flowPrefill.test.ts` alone | 54 passed |
| CI on the PR | still queued when this was written |

Seen red: 50 of 51 tests against a stub (the sign-out test passed there and was made stricter); the seven baseline tests before their lines existed; the three cases from the review. 17 single removals of a check in `flowPrefill.ts` each made the suite fail; this was before the review fixes.

Refused calls: none.

## Not verified

- Full web and API unit suites, integration suites: left to CI. Contract tests of the API were not run, because nothing they read changed.
- Translations were not read by native speakers.
- Nothing was run in a browser.

## Decisions for the owner

1. **A draft without a chosen organization.** Kept the contract: a reload then shows the last known owner with the latest text. The alternative is `owner: FlowPrefillOwner | null` in the draft, which shows exactly what was left.
2. **Storage that fills up.** Each unused choice stays up to 24 hours, and from wave 9 it holds whole ticked rows. Many large ones in one tab can end in "The browser did not store the choice" until sign-out or expiry. Recommended for wave 9: keep only the newest few entries, or store without the ticks when the browser refuses.
