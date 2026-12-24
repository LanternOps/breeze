# Handoff: the scan page shows the scans of all devices, the password card shows a share

PR: #15259, https://github.com/LanternOps/breeze/pull/15259
Branch: `fix/fleet-scans-and-password-share`, base `main`. Not merged, issue not closed.

## Answers the brief asks for

- **Removed or moved devices.** As on the other security lists, decommissioned devices are left out, and a device that moved shows, with its scans, under its present organization. Both are tested.
- **Permission and scope.** `devices:read`, as the device's own scan list. The organization of the request, the caller's organizations and the caller's sites are applied with the shared helpers. An organization the caller has no access to: 403.
- **Refresh.** The brief says "keep the interval", but the Scans tab had none; only the Sweeps tab refreshed itself (10 seconds). The Scans tab now uses that interval for the running scans; the history is read again when a running scan ended, and once a minute. Nothing is read while the page is hidden.
- **Cancel.** The scans page had no Cancel button; Cancel is on the device's Security tab and stays there. Its route is tested for a scan the new list shows. No button was added to the page.
- **The 60 for devices without data.** This part had already been fixed in the card's average; what was left was that an average score was shown. The card and the API field now hold the share.
- **Overall score.** Unchanged; an integration test holds the score and the weights (green before and after the change).
- **Migration.** None.

## Other cards on `/security` with the same fault (not changed)

- Antivirus and firewall cards: they divide by all devices, those with an unknown state included; their own pages divide by the devices that reported.
- Encryption card: it divides BitLocker and FileVault by all devices, also Linux devices and devices that sent nothing.
- The overall score itself averages stand-in values for data that is missing. The brief says it must not change.

These need their own decision about what the denominator is, so they are not the same small change.

## Decisions for the owner

1. **An index for the list of all scans**, ordered by the start of the scan. No migration was made, as the brief says. It would let the page stop reading early; the total still counts every matching scan. Recommendation: add it, in a PR of its own.
2. **A Cancel button on the scans page?** Recommendation: yes, later; it is a new control.
3. **`GET /security/password-policy` (its `summary`) and the AI tool's `password_policy` view** count Quick Support and parked devices; the page's tiles, and the card, do not. The card follows what the page shows. Bringing the summary in line touches `compliance.ts`/`helpers.ts`; `helpers.ts` was to be left alone.
4. **`passwordPolicyCompliance` changes its meaning** for API readers, from an average score to a share. The field name fits the new meaning, so it was kept.
5. **An AI tool for the scans of all devices** does not exist; the route is marked `tool_in_later_wave` in `mcpCoverage.ts`.
6. With no state filter there are two lists. A scan that moves from running to ended between two reads can be missing from both for one refresh.

One private note for the orchestrator: `apps/api/src/routes/security/fleetScans.ts`.

## Seen red first

- API, real database: `securityFleetScans.integration.test.ts` 9 of 9 red without the route (a tenth case was added later); `securityPasswordShare.integration.test.ts` 4 red, and the score test green before and after.
- Mutation checks, one test or more red for each: site limit removed (2), `asOf` ignored (1), order without the tie-break (1), removed devices kept (1), the 403 removed (1), unlisted devices counted (1), a score weight changed (1).
- Web: `SecurityScanManager.fleet.test.tsx` 11 of 11, `scansHash.test.ts` 2, `SecurityDashboard.test.tsx` 3.
- After the review: two lists past their last page at once, 1 red without the fix.
- A fault found by a test on the way: the device filter's list stayed empty when opened again after a filter was cleared. Fixed.

## Review summary

Review run: in-session reviewer subagent.

| Finding | Result |
|---|---|
| The new route file had no entry in the MCP coverage list | Fixed: `mcpCoverage.ts` |
| The site-scope contract scan did not know the shared helper `siteScopeCondition` that the route uses | Fixed: added to the scan's names |
| Both lists opened past their last page at once: one page change undid the other | Fixed, with a test seen red first |
| No test opened a page past the end on this screen | Fixed by the same test |
| The search index of the docs still had the old text | Fixed: regenerated |
| The summary of `GET /security/password-policy` counts Quick Support and parked devices, the page's tiles and the card do not | Not changed; a decision for the owner |
| An index for the list of all scans | Not changed: no migration in this PR; a decision for the owner |

Checked without a finding: access and filters, `asOf`, the read hooks, the address round trip, the security score, other readers of the changed fields, the 8 languages, the removed tests.

## Checks

- API integration suites `security` (real Postgres and Redis): 23 files, 232 passed. New: `securityFleetScans` (a partner user, one limited to organizations, one limited to sites, an organization user, each with scans on more than 30 devices; pages while scans start and end) and `securityPasswordShare` (the card against the Password Policy page; the overall score).
- API unit suites `security`: 102 files, 1905 passed. Contract tests: 287 files, 9511 passed, 3 skipped.
- `test:site-scope-coverage` 15, `test:rls-coverage` 117, `test:integration-suite-coverage` 5, `mcp-coverage` 13 passed.
- Web: `src/components/security` 57 files, 942 passed, on the final commit; `src/hooks` 167; `src/lib` 4786 passed and 1 failed (a missing marker for a translation key; fixed, `src/lib/i18n` then 374 passed); `src/locales` 601.
- `node --test .github/scripts/*.test.mjs`: 1652 passed.
- `pnpm pre-pr`, complete, on the final commit: 59 of 60 checks passed, the web typecheck and ESLint for both apps included. The one that did not pass is the API typecheck: it ran out of memory here. The `Type Check` job of the CI passed on the same commit.
- CI on the final commit: every job passed or was skipped, none failed. An earlier commit failed `Type Check` on two rows of a new test file; fixed.
- The numbers of the API suites are from before the last merge of `main` and a type-only change to one test file; the CI ran them again after both.

## Refused calls

None. The pull request and its comments went through on the first try.

## Not verified

- The page against a running API and agent. The browser check (1440 and 390 px, light and dark) ran on mocked answers and in English; the other seven languages have only the locale tests, and no native speaker read them.
- Cancel was not clicked in a browser.
- Suites left to CI: the whole API unit suite, the whole web suite, and the integration suites outside `security`.
- The two new integration files have no measured time in `.github/ci-timings/integration.json`; that file holds times measured in CI, so none were made up.

## Release note

- **The IOC Scans page shows the scans of every device.** Active Scans and Scan History used to cover only the first devices. They now list all of them, newest first, with page numbers, a total, and filters for state and device that stay in the address. New API read: `GET /security/scans`.
- **The password card on the Security page shows the share of compliant devices.** It used to show an average score. It now shows the same percentage as the Password Policy page, and how many devices sent no data. API readers: `passwordPolicyCompliance` in `GET /security/dashboard` is now that percentage, with the counts in `passwordPolicy`.
