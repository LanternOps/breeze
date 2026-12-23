# Handoff: compliance of every policy, and complete CIS lists

PR: #15143, https://github.com/LanternOps/breeze/pull/15143 (branch `fix/compliance-lists-complete`, base `main`)

Premise check: holds. The route for one policy answered 404 for a configuration policy without an organization, and the web offered its tab.

## Points of the brief

| Point | State |
|---|---|
| 1. Who may read a partner-wide policy | Done. `policyReadCondition`, the rule of `GET /configuration-policies/:id`. Everybody else gets 404 |
| 1. Whose results | Done. One condition on the device's organization for rows, numbers and failing devices: the policy's partner, the caller's reach, the `orgId` of the request, the site limit |
| 1. Inherited rules | Done. See the rule below; the answer says it in `coverage.rulesFrom`, the tab in words |
| 1. Row names its organization | Done: `deviceOrgId`, `deviceOrgName` |
| 1. `getConfigPolicyComplianceRuleInfo` | Done. For a partner-wide policy it reads only partner-wide policies of that partner on the policy's effective links |
| 1. Real-database tests | Done: `policyCompliancePartnerWide.integration.test.ts`, 9 tests |
| 2. Compliance tab | Done: pages with the total, status filter on the server, five numbers that lead to their results, links to device and organization, a text each for no rules, nothing evaluated yet, and could not be read |
| 2. Failing devices | Done: **Non-compliant** lists all failing results. `nonCompliantDevices` in the answer covers the page; the docs say so |
| 3. CIS lists | Done: paging, `search`, the filters of today, `sort=score`, stable order. `cisListsSearchPaging.integration.test.ts`, 6 tests |
| Docs | Done: `policy-management`, `configuration-policies`, `cis-hardening`, and the OpenAPI entry. The table in `reference/api` has only method, path and description, so it did not change |
| Locales | Done: 8 languages; 7 keys that nothing uses any more are gone |
| Migration | None needed |

Left out: nothing. The `configuration-policy` skill does not exist in this repository.

**Inheritance rule.** The scanner stores a result under the feature link that holds the rule, so a policy and all policies that inherit its rules share the results, and a result does not say which policy reached the device. A partner-wide policy reports every device evaluated through its link, whether it is the parent or a child.

## Caller, policy, answer

| Caller | Policy | What the answer holds |
|---|---|---|
| Partner user, all organizations | Partner-wide, of the own partner | Results of both organizations of that partner |
| Same, with `orgId` | same | Results of that organization only |
| Same, with an `orgId` outside the caller's reach | same | 403 |
| Person limited to one organization, at the partner or in the organization | same | Results of that organization only |
| Person limited to one site | same | Results of devices of that site only |
| User of another partner | same | 404 |
| Any caller who may open it | Partner-wide child that inherits its rules | The results of the shared link, `coverage.rulesFrom: "parent"` |
| Any caller | Policy of one organization | As before, with the added fields `totals` and `hasRules` |

## Requests before and after

| Page | Before | After |
|---|---|---|
| Compliance Status | `/policies/:id/compliance` once; nothing for a policy managed by the MSP | `/policies/:id/compliance?page=1&limit=50[&status=…]` per page or filter, for every policy |
| CIS Compliance | `/cis/compliance?limit=200[&osType=…]` | `/cis/compliance?limit=50&offset=0&sort=score[&search=…][&osType=…]` |
| CIS Baselines | `/cis/baselines?limit=200` | `/cis/baselines?limit=50&offset=0[&search=…]` |
| CIS Remediations | `/cis/remediations?limit=200[&status=…]` | `/cis/remediations?limit=50&offset=0[&search=…][&status=…]` |

## Checks

| Check | Result |
|---|---|
| Integration files that name compliance or CIS, with the new ones | 22 files, 141 passed. The two new files again on the final code: 15 passed |
| API unit: `routes/policyManagement`, `routes/cisHardening` | 148 passed |
| API contract tests | 9480 passed, 3 skipped (285 files) |
| Web: `configurationPolicies`, `cisHardening` | 1777 passed (115 files) |
| Web: guards, `lib/i18n`, `locales`, `shared/list` | 2178 passed, 1 todo (120 files) |
| `pnpm pre-pr`, with ESLint, API typecheck and `astro check` | 59 passed, 1 failed: the API typecheck ran out of memory and was killed. Run in parts instead: all API sources passed, and so did the three API test files that this branch touches. The other API test files are left to CI. `astro check` passed. Run before the last merge of `main`, which touches none of the files of this branch; the route tests, the CIS and compliance tab tests and the locale tests passed again after it |

Seen red first: the 15 new integration tests (the test of the score order needed another fixture to fail for the right reason); 27 web tests for the tab and the lists; the test for a null character in a search; the tests for a link followed inside an open list and for a search cut inside a character. Not seen red: the new tests for the tab in the CIS link, for the filter in the link of a policy, and for the locked decision buttons were written together with their code.

## Review

One in-session reviewer subagent, reading only. No serious finding. Fixed: a page of a link followed inside an open list was lost; decision buttons of a remediation stayed active while the list was read again; a search could be cut inside a character; the OpenAPI entry missed the new parameter; a null character in a search now gives 400. Not fixed: see the first decision below.

## Release note

- Compliance status now works for configuration policies managed by the MSP: it covers the devices you can see in all organizations, or in the selected one, and names the organization of each device.
- The Compliance Status list of a policy pages through all results, and its numbers open the matching results.
- The CIS Benchmarks lists page through all rows, and their search covers all of them.

## Decisions for the owner

1. A link with a filter, followed while a feature has unsaved changes, opens Compliance Status without the filter after **Discard**. Left as it is.
2. `overall` still holds the numbers that match `status`; the numbers over all results are in the new field `totals`.
3. A malformed `orgId` on `/policies/:id/compliance` now gives 400 for every policy; it was ignored.
4. `sort=score` is a new parameter: the page showed the lowest score first, and only the server can do that over all pages.
5. The tab offers at most 100 rows per page, the limit of the route.
6. The tab of the CIS page is now in the URL hash, so that search and page can be shared in a link.
7. Approve and Reject on a CIS remediation are disabled while the list is read again, because the rows now stay on screen meanwhile. The actions themselves did not change.

## Not verified

- Nothing was seen in a browser: not the tab, not the three lists, not the pager at narrow widths.
- The typecheck of the API test files that this branch does not touch: left to CI.
- The complete API unit suite and the complete web suite: left to CI, whose result was not awaited.
- The translations were not read by a native speaker.

Refused calls: none.
