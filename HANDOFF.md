# Handoff: Wave F2, Alerts on the shared filter bar (#14888), round 2

PR: #15136, https://github.com/LanternOps/breeze/pull/15136
Branch: `feature/14884-shared-ui-parts/wave-14888`, base `main`. Not merged, issue not closed.
Round 1: branch `handoff/cloud-14888-alerts-bar`.

## Release note

Alerts uses the same filter bar as Devices. Search, status, severity, time range and device filters stay in the link. You can filter alerts by a device group and save device conditions as a group. Old links still open.

## The points

Test paths are under `apps/web/src/components/`.

| # | What it does now | Test |
|---|---|---|
| 1 | The bar reads the sites itself, again for another organization. Until they are there, and after a failed read, a value is typed; a failed read offers Retry. In all organizations a site says its organization, in the picker and on the chip. | `alerts/AlertsPage.siteNames.test.tsx`, with the real store |
| 2 | Two choices are joined only on a field with one value for each device, and only when the change adds one of them. | `shared/filter/filterGroup.test.ts`, `filters/oneValueFields.test.ts`; Alerts: `AlertsPage.saveAsGroup` "a rule with two groups"; Devices: `DeviceFilterToolbar.bar` "a rule with two groups" |
| 3 | A refusal is about the site only when the request names no device and no device rule. It goes when the filter changes. The bar stays, also while the site is read. | `alerts/AlertsPage.siteFilter.test.tsx` "a refused list and the filter bar" |
| 4 | "Try again" and a second visit show the loading state. | `alerts/AlertsPage.filterStates.test.tsx` "a filter that failed" |
| 5 | One component. Groups, saved filters, custom fields and sites are read once `devices.read` is known. | same file, "permissions that arrive late, or not at all" |
| 6 | The linked alert opens when the permissions cannot be read. | same block |
| 7 | Groups and device fields go only when the number of devices is known to be 0. | same file, "Groups and device fields" |
| 8 | The picker names the organization of each device in all organizations; the chip does too. | `alerts/AlertsPage.siteNames.test.tsx` "the device picker" |
| 9 | "Update group" lists severity, status, search and site as not saved. | `alerts/AlertsPage.saveAsGroup.test.tsx` |
| 10 | A press sets the severity and "active or acknowledged"; pressing the active one takes both away. | `AlertsPage.filterStates` "the severity strip" |
| 11 | One test for each named fault. | `AlertsPage.filterStates`, `AlertFilterBar.test.tsx` |

### Fields with one value and with several (point 2)

`filters/oneValueFields.ts` names every field of the device registry, and its test fails for a new field in neither list. The lists follow how the API evaluates each field.

- Several values: `groupId`, `software.installed`, `software.notInstalled`, `software.version`, `software.vendor`, `network.ipAddress`, `network.publicIp`, `network.macAddress`, `tags`, `workloadRuntimes`.
- One value: all others. A custom field holds one: no custom field type takes a list. A page's own field holds one, as before.
- A field under a prefix follows its base key.

### The strip's number (point 10)

It can be said as a filter: severity, and status active or acknowledged. It counts the organization and the site in view; the search and the other conditions of the filter do not change the number, and a press keeps them. With such a condition the list can be shorter than the number.

## Seen red

- Before the code: the tests of the changed behaviour of points 1 to 10, except the typed text of point 5, which was run against the code of round 1 and failed there.
- By taking the behaviour out again, one at a time: every fault that point 11 names, and 12 more (requests before the permission, the linked alert, an unknown number of devices, the organization beside a device, the text of "Update group", a refusal that stays, a refusal that names a device, the old failure, joining on every field, sites of the earlier organization, the strip shown as pressed, the picker's key).
- Not seen red: "what is being typed stays in its box when the read fails" (`siteNames`). It passed before the change that it was written for.

## Review

One in-session reviewer subagent read the new commits. Five findings, none of high severity. Four were real and are fixed, each with a test that was red first:

1. The Groups menu could stay at "Loading" when the read after a pause failed.
2. Advanced could show two rows under "and" while the list showed either of them.
3. Text typed before the sites were there went out beside a site chosen afterwards.
4. The chip of a device did not name its organization, and the device picker did not say that the organizations could not be read.

The fifth, that a failed site read empties the text box, does not happen; a test now holds it.

One note from the review is taken over without a test: a number of devices counts as known only once an answer has come.

## Checks

| Check, after the last code change | Result |
|---|---|
| all of `src/components/devices` | 378 files, 6,086 passed |
| `alerts`, `dashboard`, `sites`, `analytics`, `shared`, `filters`, `src/hooks`, `siteLinks`, the guards, `src/lib/i18n`, `src/locales` | 348 files, 4,737 passed, 1 todo |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped; `astro check` is its "typecheck @breeze/web" |

`origin/main` was merged once more after these runs. That merge changes no file under `apps/web`, so they were not repeated.

## Not verified

- Nothing was seen in a browser: no stack ran here. This includes the pressed look of the severity strip and the bar beside a site that is refused.
- `e2e-tests/tests/alerts-filter.spec.ts` was not run.
- The whole web and API unit suites and the integration suites: left to CI. The API contract suites passed in round 1 and were not run again; round 2 changes no API file.
- The translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- A press on another severity in the strip moves to it in one press; it does not add it.
- A press on the strip replaces a status that was chosen before; pressing again leaves no status, not the earlier one.
- With no device and no alert in view, the page still shows only "Install your first device", without the bar. Nothing is filtered there.
- While the groups are not read, "Device: Device Group" takes typed text too, like the site.
- A deleted site or device in a link is shown by its id, as on the Devices list.
