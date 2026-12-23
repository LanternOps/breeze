# Handoff: software lists are complete, or say what they show

- Pull request: #15137, https://github.com/LanternOps/breeze/pull/15137
- Branch: `fix/software-lists-complete`, base `main`
- Premises: all three held on `origin/main` at the start (`6b52a99154`).

## Points

1. **Deployments filter on the server: done.** Rows and total share one condition, with the organization condition and the site predicate on both. The aggregate status is one SQL expression beside the function. Fleet requests filter by status and dates in the same way. They have no kind of schedule, so that filter is not offered there. The filters were not in the address before and still are not.
2. **Results of more than 200 devices: done.** Pages, total, status filter. The timer reads the page on screen again. The filter offers the four statuses that the server stores (not finished, completed, failed, cancelled); "Downloading" and "Installing" are agent reports on a stored "pending".
3. **Library: done.** See "Users of `catalogItems`".
4. **Recent violations: done.** Steps 25, 100, 250, 500. Two of the four numbers can be buttons:
   - *Active policies* opens the table of policies when the table holds all of them.
   - *Violations* (devices) opens the violations when all were read and their devices are as many as the number.
   - *Devices checked* and *Compliant* stay text: no list shows exactly them.
   - The policy opens in the editor of this page, since a policy has no address of its own. A policy made by a configuration policy is named without a link, as it is not edited there.
5. **Run script on the devices of an application: done.** `useScriptRun` holds the picker, the question, the request and the answers. The Devices page uses it too.

## New parameters

| Route | Parameters |
|---|---|
| `GET /software/deployments` | `scheduleType`, `createdFrom` (included), `createdBefore` (excluded); `status` now filters |
| `GET /software/deployment-requests` | `status`, `createdFrom`, `createdBefore` |
| `GET /software/catalog` | `source` (`winget`, `brew`, `installer`), `integrationsOnly`, `includeCategories`; `category` takes any text of 1 to 100 characters |

An unknown value answers 400.

## Requests before and after

| What | Before | After |
|---|---|---|
| Deployments, no filter | `GET /software/deployments?page=1&limit=20` | the same |
| Results, first read | `GET …/results?limit=200` | the same; then `&offset=`, `&status=` |
| Library | `GET /software/catalog` | `GET /software/catalog?page=1&limit=50` plus filters |
| Library, facts of the whole | none | `GET /software/catalog?integrationsOnly=true&includeCategories=true&limit=100` |
| Violations | `GET /software-policies/violations?limit=25` | the same; then 100, 250, 500 |
| Names of policies that are not on the page | none | `GET /software-policies?limit=200&isActive=false`, and `isActive=true` only when the table does not hold all active ones |
| Run script | `POST /scripts/:id/execute` `{deviceIds, parameters?, runAs?}` | the same body, now also from the drawer |

Bodies of all other buttons are unchanged.

## Users of `catalogItems` in `SoftwareCatalog.tsx`

| User | What was done |
|---|---|
| `#versions=<id>` link | A row on the page is used; otherwise the package is read by its id |
| `catalogComplete` for the built-in panel | Now `integrationsKnown`: the separate read of integration packages answered and was complete |
| `builtinProviders` | From the separate read, the page and the open package |
| Readiness of Huntress and SentinelOne | Follows `builtinProviders` |
| Number of SentinelOne versions | From the same three sources |
| Categories on offer | From the server, for the whole library; a failed read is said, with Retry |
| Sources on offer | Always all three; the server filters |
| Cards on screen | The page of the server |
| Add a package | The list searches for the new name and reads again, so the new package is on screen |
| Delete a package | Hidden at once, then the list is read again |
| "No packages yet" | Only without a filter; with one it is "no match", with Clear filters |
| Name in the wizard | Kept from the moment Deploy was pressed |
| After a built-in package is added | Both reads run again |

Other pages read the first 50 packages on their own and were not changed: the pickers in the policy form (through `ComplianceDashboard.tsx`), `DeploymentWizard.tsx`, `SoftwareVersionManager.tsx` and the automation editor.

## Review

Review run: in-session reviewer subagent. Four findings, all fixed:

1. The extra read of policy names returned active policies only, and the test's mock hid it.
2. The results filter offered three statuses that the server never stores.
3. A failed read of the names was shown as "This policy cannot be shown".
4. For "all matching" over all organizations, the Run script question could name too few organizations. It now says that several can be involved; this applies on the Devices page too.

## Checks

| Check | Result |
|---|---|
| API unit suites named in the brief | 36 files, 1076 passed |
| API integration `integration/software*`, real database | 46 files, 445 passed |
| API contract tests | 284 files, 9467 passed, 3 skipped |
| Web `src/components/software` | 80 files, 932 passed |
| Web `devices/list`, guards, `i18n`, `locales`, `services` | 137 files, 2694 passed, 1 todo |
| Web `DevicesPage`, `DeviceDetailPage`, `DeviceGroupsPage` | 41 files, 441 passed |
| `astro check` | 5521 files, 0 errors |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory, so it is left to CI. A typecheck of the changed API files and what they import reports no error. |

The API checks ran before the later web commits and before the merge of one commit of `main`; no API file of this branch changed after them.

**Seen red:** API unit 7, API integration 9 of 10 (the site test passed from the start, as it guards what was there), deployments 12, results 10, library 38 (most because the mock now expects the new request), violations 11, Run script 10, review findings 4. The guard against direct `scrollIntoView` failed once and was fixed.

**Refused calls:** none

## Not verified

- Nothing was seen in a browser: no page of this work was looked at.
- The complete API typecheck (left to CI, see above).
- The whole API unit suite, the whole web suite and the other integration suites are left to CI.
- Translations were not read by native speakers.

## Decisions for the owner

- `category` of `/software/catalog` was a fixed list of 8 that refused stored values. It is now free text.
- `source`, `integrationsOnly` and `includeCategories` go beyond "one line of API". Without them the source filter and the built-in panel would have needed every page.
- A new package puts its name in the search box. Is that wanted, or is a message enough?
- The Devices page now also says "not known" after no answer, and has the changed question for devices of unknown organizations.
- Should the other pickers that read only the first 50 packages get a follow-up?

One private note for the orchestrator: `apps/api/src/routes/softwarePolicies.ts`.

## Release note

- Software deployments: the filters for status, schedule and dates now look at every deployment, and the number found is the real total.
- Deployment results can be paged and filtered by status beyond 200 devices.
- The software library searches, filters and pages through the whole library.
- Recent violations can load up to 500 entries and name the policy and the applications.
- Run script is available on the devices of an application in the software inventory.
