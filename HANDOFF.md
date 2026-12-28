# Handoff: spec "device questions belong on the Devices list"

- PR: #15631 (draft), https://github.com/LanternOps/breeze/pull/15631
- Branch: `docs/spec-device-questions`, one file: `docs/superpowers/specs/2026-12-28-device-questions-on-devices-list-design.md` (348 lines)

## Summary

1. The idea holds, with one correction: five of the seven pages (antivirus, firewall, encryption, password policy, OneDrive)
   already show the shared Devices list. Admin audit and Device time draw their own table, and so does the CIS tab.
2. What is missing is that the columns and filters of those pages work only on their page. They cannot be combined or saved
   as a device group.
3. Recommended (option B): each fact becomes an ordinary filter field and column of every device list. The pages keep their
   address, menu entry, tiles and drawers, and show the same list with their columns on.
4. No new saved object: a kept question is a device group.
5. Baseline drift and CIS score become filters. "Could not be verified" is not "drifting"; a failed scan has no score.
6. No new table. Two migrations: stored values on `security_status`; a "newest result" mark on the two result tables.
7. Stored values are needed for encryption state and method, password policy, account counts, admin issues and names,
   baseline result and CIS score. Antivirus, firewall, OneDrive and time need none.
8. No address and no table goes away. Three hand-drawn tables do; their old links are translated.
9. Twelve parts of at most about 800 lines. P3, P1 and P2 come first; then the families are mostly independent.
10. Existing permissions only. No agent change.

## Owner questions

1. Do Antivirus and Firewall stay as pages? Recommended and default: yes.
2. Which CIS score counts when a device has several baselines? Recommended and default: the lowest.
3. Do baseline facts on the Devices list need `audit:read`? Recommended and default: yes, as on the baseline API.
4. May time health on the list be as old as the last report (about 30 minutes)? Recommended and default: yes.
5. Do we ship ready-made device groups? Recommended and default: no.
6. May admin account names be stored in a searchable column? Recommended and default: yes, else a search of today is lost.

## Decisions for the owner

- Only the six questions above. The work took no other decision that needs approval.
- `MAX_PROJECTIONS` goes from 3 to 8 in the design (five families plus up to three that a page brings).

## Review

Review run: in-session reviewer subagent, one round, code reading only. 12 findings, all fixed in the text. The largest: the
hourly baseline evaluator runs in one transaction and must be split before it marks results; a filter on one baseline's tab
must not change meaning in a group; parts that shared files now have an order. The fixed text was not reviewed again.

## Checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | ok |
| `pnpm pre-pr` on the final commit | 58 passed, 0 failed, 0 skipped (no lint or typecheck: no package changed) |
| line count | 348, limit 350 |
| files named in the spec exist | yes, except the files it proposes |

Seen red: nothing; no test was written. Refused calls: none.

## Not verified

- Nothing was run in a browser, and no query was measured.
- That `routes/agents/helpers.ts` is the only writer of the JSON-based security facts (inferred).
- The size of each part is an estimate.
- Unit, web, integration and contract suites were not run; no file they read changed. CI and the Strix review were still open
  when this was written.

## Release note

None: a specification only.
