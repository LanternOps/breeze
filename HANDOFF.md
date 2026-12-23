# Handoff, round 2: compliance of every policy, and complete CIS lists

PR: #15143, https://github.com/LanternOps/breeze/pull/15143 (branch `fix/compliance-lists-complete`, base `main`)

## Points

| Point | State |
|---|---|
| 1. Edit and Scan of a baseline | Done. Both take no press while the list is read, like Approve and Reject |
| 2. Loading in place of an empty text | Done, on the three CIS lists and on Compliance Status: a read that runs with no rows and no total to show is a loading state |
| 3. No results here, or nothing evaluated | Done. With `coverage`: "No results on the devices you can see here". Without it: "Nothing evaluated yet", with the hint to assign the policy |
| 4. Organization switch in the header | Done on the policy page and the CIS page: tab, search, filter and page size stay, the page number goes |
| 5. One way to read list state | Done. `useListUrlState` is built on `parseListHash` and `writeListHash`; the compliance tab asks for at most 100 rows, also when a link says 200 or more |
| 6. Failed read | Done. With a filter set, **Clear filters** stands beside Retry. A 200 in a wrong shape is a failed read on all four lists |
| 7. Docs | Done: only requesting a remediation is API-only; the note about devices of other policies is described for policies managed by the MSP only |
| 8. Web tests for what stayed green | Done, see below |
| 9. `enforcementLevel` | Done. The route reads the strictest level of the rules the scanner takes: effective rules, inherited ones also from an archived parent. `getConfigPolicyComplianceRuleInfo` is back to its form on `main`, so its other callers keep their answers |
| 10. Docs | Done: the exception for a policy of one organization, `overall` and `status`, `coverage.organizations`. The text on the tab said "in all organizations"; it now says "the devices you can see here", in 8 languages |
| 11. API tests for what stayed green | Done, see below |

Left out: nothing. An index for the compliance rows of large policies is for a later pull request, as asked.

## Tests seen red

Red before the fix: Edit and Scan while reading; loading after Clear, after **Total** and after a search without a match; no results here; the hint to assign; the wording of the coverage note; the hash kept on both pages; `page=1e2&size=500`, `page=0x10&size=2e1`, `page=+3&size=25`, `page=2,3` and `size=200`; **Clear filters** after a failed read; `{}`, `data: "x"`, a missing total, `null` and totals that are no numbers; the enforcement level of an inherited rule.

Each fault put in on purpose, seen red, and taken out again:

| Fault | Red test |
|---|---|
| `onMutate()` taken out after a save | reads the list again after a save |
| `refreshKey` ignored, Baselines and Compliance | reads again when the page is refreshed |
| Rows or numbers of the organization before stay | shows no row of the organization before after a switch; the same for the numbers of Compliance Status |
| `policyId` missing from the scope of Compliance Status | shows no row and no number of another organization or policy |
| Pager offers 200 rows; `size=200` accepted | asks for at most 100 rows, and offers no more |
| Status filter of Remediations does nothing | remediations: the status, kept in the link |
| Refresh on Compliance Status does nothing | reads again on Refresh |
| Clear clears only the search | compliance: the lowest score first, and the operating system; and two on Compliance Status |
| Every search makes a history entry | makes no history entry for a search or a page |
| A page past the end says "Nothing evaluated yet" | goes to the last page from a page past the end |
| An error of a scan stays after a switch | drops the error of a scan when the organization changes |
| A filter on a policy without any result says "no match" | does not blame the filter when the policy has no result at all |
| `orgId` checked before the rule who may read the policy | answers 404 for a policy the person cannot read, whatever organization the request names |
| `search` replaces the other conditions of `/cis/baselines` | baselines: a search joins the other filters |
| The strictest level of all policies is shown | gives the enforcement level that the scanner applies |
| The id dropped as the last sort key, four lists | pages in one order when results were updated at the same time; pages in one order when the sort values are equal |
| `search` not trimmed | ignores spaces around a search |
| `orgId` that is no id | answers 400 for an organization that is no id |

Green from the start, because the behaviour was there, and not seen red with a fault: other keys of the hash are kept; the count of results that could not be evaluated; an `orgId` that is no id on the three CIS lists.

## Checks

| Check | Result |
|---|---|
| Real database: every integration file whose text has compliance or CIS in it, with the two new ones | 111 files: 1536 passed, 1 skipped, 1 failed. The failure was a time budget in `deviceListPatchComplianceBudget`, which ran beside other suites; alone it passed. This branch does not touch that code |
| The two new integration files on the final code | 23 passed |
| API unit: `routes/policyManagement`, `routes/cisHardening` | 148 passed (15 files) |
| API contract tests (`npx vitest run contract`) | 9480 passed, 3 skipped (285 files) |
| Web: `components/configurationPolicies`, `components/cisHardening` | 1856 passed (115 files) |
| Web: `lib/__tests__`, `lib/i18n`, `locales`, `lib/useListUrlState`, `lib/orgSwitch`, `components/shared/list` | 2226 passed, 1 todo (122 files) |
| `pnpm pre-pr` (ESLint, script contracts, API typecheck, `astro check`), after the last code change | 59 passed, 1 failed: the API typecheck ran out of memory and was killed. Run in parts instead: all API sources passed, and so did the three API test files that this branch touches. The other API test files are left to CI. `astro check` passed |

## Review

One in-session reviewer subagent, reading only, on the two new commits. No serious finding, four small ones. Fixed: the docs and a code comment said more about the enforcement level than it means (it is the level on the devices the policy is assigned to), and the seed of its test now assigns the policy; the CIS docs now say who gets Approve and Reject. Not fixed: decisions 1 and 2 below.

## Release note

- Compliance status now works for configuration policies managed by the MSP: it covers the devices you can see, in the selected organization when there is one, and names the organization of each device.
- The Compliance Status list of a policy pages through all results, and its numbers open the matching results.
- The CIS Benchmarks lists page through all rows, and their search covers all of them.
- Switching the organization in the header keeps the tab, search and filter of a policy page and of the CIS Benchmarks page.

## Decisions for the owner

1. "No results on the devices you can see here" follows `coverage`, as asked, so it appears for policies managed by the MSP. For a policy of one organization the text stays "Nothing evaluated yet", also for a person who sees only some of its sites.
2. Edit and Scan keep their usual title while they are disabled for a read, as Approve and Reject do. `ui-coherence.md` asks for a reason in the title of a disabled control; the wait is short, so no text was added.
3. The enforcement level of a policy without an assignment is that of its rules, as on `main`, although no device is evaluated for it. An archived policy answers `monitor`.
4. The page size stays on a switch of the organization, beside tab, search and filter.
5. A page size that the compliance route does not have (200, or more) becomes 100, not the default of 50.

## Not verified

- Nothing was seen in a browser.
- The typecheck of the API test files that this branch does not touch: left to CI.
- The complete API unit suite and the complete web suite: left to CI, whose result was not awaited.
- The translations were not read by a native speaker.

Refused calls: none.
