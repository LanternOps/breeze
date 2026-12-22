# Handoff, round 2: device groups card on the device record (#14588)

PR: #14954, https://github.com/LanternOps/breeze/pull/14954 (branch `feat/14588-device-record-groups`). Not merged.

## Done

1. **Card text.** "Open the group, then select All organizations to review it", in all 8 locales.
2. **Fallback read removed** from `deviceGroupStanding.ts`, with its helper `addNamed`. The two functions it called in `deviceGroupOwnership.ts` stay: other code uses them. The test that an organization user gets a partner-wide group by name, type and owner only is kept.
3. **Time limit.** `deviceAdmissionState` returns no state for `FilterQueryTimeoutError`; the other groups still answer. The test has Postgres cancel a real statement inside the request's transaction. The API reference, OpenAPI and shared type now name this meaning of `null`.
4. **Another organization's group.** The test now writes real membership rows to three such groups, with the owner trigger off, and shows that a viewer of both organizations does get the sibling organization's group.

`origin/main` was merged (merge commit), and the docs index regenerated after it.

## Seen red first

- 1: the card test failed on the old text.
- 2: the new assertion failed because the fallback read was called.
- 3: the route answered 500.
- 4: with the service deliberately broken, this case and the name-only case fail. The change was reverted.

## Checks

| Check | Result |
|---|---|
| Real Postgres as `breeze_app`: `deviceGroupStanding`, `deviceListAdmissionProjection`, `deviceGroupAdmissions*`, `deviceGroupPartnerAdmissions`, `deviceGroupReviewAssistant` | 89 passed (7 files) |
| API unit and contract: device group services and routes, the new route, OpenAPI, group target judging, MCP coverage, docs tools | 977 passed (30 files) |
| Web: the card, the overview order guard, admissions, device lists, `src/lib/i18n`, `src/lib/__tests__` | 1891 passed (104 files) |
| `pnpm pre-pr`, before the last merge of main | 60 passed, 1 failed: the API typecheck ran out of memory in its test half. The API test files this PR adds or edits pass when checked on their own. The full test half is left to CI |
| API source typecheck (`tsc --build tsconfig.src.json`) | passed |

## Not verified

- API typecheck of all test files: ran out of memory, left to CI.
- Full unit suites and the other integration suites: left to CI.
- The e2e spec was not run, and the card was not looked at in a browser.
- Translations were not read by native speakers.

## Decisions for the owner

- An unreadable rule still gives "Pinned, not matched", the same answer as the Devices list; only the time limit gives no state. "Like the unreadable rule" was read as "contained to its own group".
- A group without a state for this reason sorts with the ordinary groups, and its line follows `jobs`.

Refused calls: none.
