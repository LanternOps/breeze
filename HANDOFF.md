# Handoff: cloud-states-security-pages

PR: #15224, https://github.com/LanternOps/breeze/pull/15224 (branch `fix/failed-reads-security-pages`). Not merged.

## Findings

All findings of the brief are done; no premise failed.

- Cost A: `/security` F3; `/security/recommendations` F1; `/security/score` F1; `/security/trends` F1; `/sensitive-data` F3; `/security/scans` F5; `/security/vulnerabilities` F3.
- Cost B: shared fault SF2 on its 13 pages; `/security` F9; `/security/edr` F4; `/sensitive-data` F10; `/pam` F8; `/security/antivirus` F1; `/security/password-policy` F3; `/security/admin-audit` F3; `/security/detection-rules` F1; `/incidents` F5; `/vulnerabilities` F3.
- Cost C: `/security/recommendations` F10; `/dns-security` F15; `/peripherals` F8; `/security/antivirus` F2; `/security/firewall` F1.

Marks set in `docs/testing/ui-coherence/security/`. `SecurityScanManager` left the baseline of hand-written selections; six stale keys left the baseline of humanized keys.

## Review

Review run: in-session reviewer subagent. 10 points, 9 fixed with a test that failed first, 1 left (see the first decision).

## Checks

| Command | Result |
|---|---|
| `vitest run` for `security`, `pam`, `dnsSecurity`, `sensitiveData`, `peripherals`, `vulnerabilities`, `incidents`, `dashboard` under `apps/web/src/components` | 131 files, 1784 passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 1813 passed, 1 failed: a wrong translation key in `FindingsTab`. Fixed; that suite, the paged lists and `sensitiveData` then passed (108) |
| `cd apps/api && npx vitest run contract` (before `main` was merged in; nothing in `apps/api` changes here) | 286 files, 9491 passed, 3 skipped |
| `pnpm pre-pr` (eslint, script contracts, `astro check`) | 57 passed, 0 failed |
| `tsc --noEmit` in `apps/web`, after the last fix | no errors |

## Seen red

- Every new test file ran against the old sources. Failed there: overview 19 of 19; EDR lists 12 of 12; sensitive data 18 of 22; threat address, threat lists and scan manager 26 of 29; peripherals and DNS 24 of 25; PAM 42 of 42; the remaining security pages, incidents and vulnerability totals 37 (that run also held 42 passing tests of files whose sources were already new).
- After the review: paged lists 18 of 24, the other review points 8 of 8, each on the code before the fix.
- The tests that passed on old code are refusals the pages already handled, and the plain "there is none" text.

## Refused calls

None.

## Not verified

- No browser: nothing was looked at in a running stack, in light or dark, or on a narrow screen.
- The translations were not read by native speakers.
- Whole web suite, whole API unit suite and integration suites: left to CI.

## Decisions for the owner

1. `fetchVulnStats` in `apps/web/src/lib/api/vulnerabilities.ts` drops the status, and the file is outside the brief. A refused read of the fleet totals therefore shows the notice with a Retry. Keep the status there?
2. PAM rule form: a new rule waits for the sites, because without them it would cover the whole organization. After a refusal of the sites that wait does not end, and the form says why. Should such a person be able to choose the whole organization explicitly?
3. PAM rules list: the names of sites and signer groups still fall back to ids without a word when their read fails. Not named in the brief.
4. The scan history is still read for the first 25 devices only (another finding).
5. The scan picker now searches all devices, and no longer shows the protection status per device.

## Notes

- `/security`: a failed read of the coverage is said only when a provider is connected.
- `/security/scans`: the threat filters are in the address, not the page number. A malformed threat address shows the error of the threat view, which is unchanged.
- `/security/antivirus`: a refusal of the totals ends the page, as on its sibling pages.
- "Add Device" on an empty list is shown only to people who may add one.
- PAM requests and audit: "Clear filters" shows all statuses, not only pending.
- Live refresh in PAM keeps rows under a notice when it fails.
- One private note for the orchestrator: look at `apps/web/src/components/pam/PamRuleModal.tsx`.
