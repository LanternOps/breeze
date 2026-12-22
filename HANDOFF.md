# Handoff: wave C4b, configuration policy record (#14904)

**PR:** 15043, https://github.com/LanternOps/breeze/pull/15043
Branch `feature/14884-shared-ui-parts/wave-14904`, base `main`. Not merged, issue not closed.

**Premise:** held. `components/shared/record/` with `recordAction` and `RecordState` is on main.

## Where this differs from the shell author's note

The page draws `RecordHeader` and `RecordState` inside a `StateRegion`. It does not use `RecordPage` with `body`, `activeTab` and `onTabChange`.

- `/configuration-policies/new` becomes the created policy's page in place, in the middle of the first feature save. The open editor must stay mounted.
- `RecordPage` always draws its own header (create mode keeps `PolicyCreateHeader`) and keys its content by id, so the editor would remount.
- The guard accepts `RecordHeader` for a variant. A test holds the editor to the same DOM node across the create.
- The hash and the unsaved-changes guard are the page's own, unchanged.
- Deactivate is `confirm: 'warning'` with `'own'` and the present dialog, so `config-policy-deactivate-confirm` stays.

## Links and tests

| Link | Built by | Test |
|---|---|---|
| `/configuration-policies/<id>` | `EntityLink` (site policies), policy list, Copy dialog, parent and child links, `DevicePatchStatusTab`, `DeviceEffectiveConfigTab`, `MonitorEditor`, `ConversionPendingBanner`, `policyNotAssessedNotice` (API) | page shell tests |
| `#monitors` | `MonitorEditor`, `DeviceMonitoringTab`, `PendingPoliciesList`, `LegacyFreezeNotice` | `passes every feature link …` |
| `#alert_rule`, `#monitoring` | old links | `redirects legacy deep link … to Monitors` |
| `#assignments` | old links | `#assignments opens the Applies-to drawer` |
| `#overview` | old links | `#overview lands on a feature, with the details form open` |
| `#<feature>`, `#compliance_status` | the rail | hash deep-linking tests |
| `/configuration-policies/new`, `?feature=` | policy list, Breeze Defaults | create tests |

## What a user notices

- Copy, Deactivate, Archive and Restore are under More actions. Activate is the one button in front. Edit details stays beside the title.
- The back icon is gone (also on the create page); the breadcrumb leads to the list.
- A badge for the owner: the organization, linked except for organization users, or Partner-wide. "Managed by <organization>" stays, so the name shows twice.
- A line when the page header is on another organization.
- 403, 404 and other failures have their own state, with Retry where it can help. The first load is a skeleton.
- State actions say why they are disabled while a change runs.
- A re-read answered 403 or 404 replaces the page and drops an unsaved edit. Other failed re-reads keep the page, as before.

## Lost or moved

- Icons on the moved actions.
- Restore's hover text ("Restores the policy as Inactive."). The shell has no hint for an action that can run. The message after Restore still says it.
- `restoreHint` and `configPolicyDetailPage.loadingPolicy` are unused in all 8 locales. They are outside this wave's block, so they stay.

## Existing tests

One assertion changed: the accessible name of the back icon, which the plan removes, is now asserted on the breadcrumb link with the same `href`. Tests of a moved action open More first. The two header test files render through `RecordHeader`; their assertions are unchanged. All existing test ids stay.

## Checks

| Check | Result |
|---|---|
| Web: policy folder, `src/lib/__tests__`, `src/locales`, `src/lib/i18n`, `shared/record` | 209 files, 3433 passed, 1 todo |
| API: `npx vitest run contract` | 284 files, 9464 passed, 3 skipped |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped; includes the web typecheck |
| eslint on the changed components and tests | clean |

**Seen red:** 44 of 190 before the change. The page's state tests failed because the states were missing; most header tests failed because the functions they call did not exist yet. Not seen red: the open "Parent of" list test and the stronger failed re-read test, both added after the review.

**Browser:** Chromium, stubbed API, 1280 and 375 px: active, inactive partner-wide, read-only, another organization's policy, Deactivate from menu to message, loading, 403, 404, 500, create. No horizontal overflow, no page error. At 375 px the actions take their own line under the facts. Deactivate wrote nothing before the confirmation and once after it; focus returned to More. The four old hash links opened their views at 1280 px. An early run failed in the Monitors editor because the stub answered with the wrong shape; with the stub corrected it opened.

## Review

Review run: in-session reviewer subagent. No blocking finding. Three small ones fixed (open list closing, two weak tests); the rest are in the PR comment and below.

## Refused calls

None.

## Not verified

- The three `config-policy-*.spec.ts` Playwright specs were not run (they need a stack). By reading, they use no control that moved.
- The whole web suite and the whole API unit suite: left to CI. CI results were not awaited.
- No API package changed, so `pre-pr` ran no API typecheck.
- The two new strings in 8 locales need a native reader.

## Decisions for the owner

1. Should a 403 or 404 on a background re-read drop an unsaved edit? It does now, as in the shared record source.
2. The organization name shows as a badge and as "Managed by". Keep both, or drop the line and its test id?
3. The user docs (`features/configuration-policies.mdx`) still place Copy and Deactivate in the header. Not changed, to stay in this page's folder.
4. Should the shared menu get a hint for an action that can run (Restore)?
5. The French error title says "stratégie", the page says "politique". It is an older string outside this wave's block.

## Release note

On a configuration policy, Copy, Deactivate, Archive and Restore are under More actions.
