# Handoff: one network asset list, waves 11 and 13

PR: #15743, https://github.com/LanternOps/breeze/pull/15743 (branch `feature/15691-one-network-asset-list/wave-15705`, ready, to `main`, comes after #15724). Not merged, issue not closed.

## For the authors of the other waves: contract

No name, type or text of the contract was changed. The contract has no text for these, so existing texts are used instead:

| Needed | Used |
|---|---|
| Why a filter is refused | `common:filterBar.unreadable.chip` ("Filter cannot be read"). `monitoring:monitorFilters.notHere` names the Monitors list, so it does not fit |
| A range that cannot be read | `discovery:discoveryProfileForm.validation.invalidCidr` |
| Label of the range box | `discovery:networkBaselinesPanel.fields.subnetCidr` |
| Printer state "Critical", "Low", "OK" | `monitoring:severities.*`, `patches:patchComplianceView.status.ok` |
| A profile with its number of assets | `networkAssets:actions.confirmLine` ("Office: 12") |
| A site or profile that could not be read | `settings:aiUsagePage.personUnknown` ("Name not available") |

What the waves that mount this must pass or know:

- `NetworkAssetFilterBar` requires `supports`; pass the same function that the list's source carries. `networkAssetFilterSupports(side)` in `networkAssetFilters.ts` is one that is ready. If wave 12 has its own `networkAssetSupports`, use one of the two everywhere, not both.
- `namesState` (optional) says whether the choices were read. Without it a missing site is called unknown.
- `printerFields` is used with the plain `FilterBar`: pass `hiddenFields` for site and organization when they have no choices. `withHeldChoices` keeps a value of a link readable when it is not a choice.

## What the plan asked for

Wave 11
- Fields, choices and quick filters: done.
- Refusals with path and translated reason, plus the bounds check: done.
- Old addresses and sort keys of Discovery and Monitoring: done.
- Filter bar with a typed range: done, not mounted yet.

Wave 13
- Printer rows and their filter match: done.
- Printer fields and supports: done.
- Old printer addresses: done.

## Answers to the brief

- `network` needs `enumValues` to be offered: tried and confirmed. With `none` and `outside` always present it is offered, also when no network was scanned (tested).
- `linked` takes booleans, `lastSeen` takes a day or a day and time in UTC: followed.
- A `profile` that is not a UUID is dropped: done; see the first decision.
- `checkListFilterBounds` is called, and every refusal has its path: done.
- No repository test asked for a change in another file.

## Deviations

- Two more exports than the plan names: `networkAssetFilterSupports` and `withHeldChoices`.
- Two more props on the bar: `supports` (required) and `namesState`.
- A field with nothing to choose from is hidden.
- An old exact subnet now finds by range, as the new filter does.

## Decisions for the owner

1. **Old link with a profile that is not an id.** The brief says drop it, so the link opens the list without that filter, and the list is longer than on the old page, which found nothing. The spec (section 7) says unknown values are never dropped. I followed the brief. The other way is to return `null` for it in `legacyAssetKeys.ts`; the list then waits until the filter is cleared. The reviewer rated this high.
2. **"Runs out within (days)"** starts at 0 and applies at once, which is the shared bar's default for numbers. Changing it means shared code, or a quick filter in wave 17.

## Look at this in a browser

Once wave 14 to 16 mount the bar, at phone and desktop width:
1. Add filter, Network: type `10.99.0.0/99`. Apply is off and the reason shows. Type `10.99.0.0/16` and apply: the chip shows the range.
2. Do the same in Advanced; remove the row and add it again. The range box is empty.
3. Tick a scanned range, then type the same one. It appears once.
4. Open old links of Discovery and Monitoring with status, type, profile, subnet and state. The chips match the link. An unknown status holds the list until Clear.
5. Compare one organization with all organizations: the organization field shows only for all, the profile field as the plan says.

Once wave 17 mounts the printers: add Printer state and the supply fields, and open an old printer link.

## Review summary

Review run: in-session reviewer subagent. One round: 1 high, 3 medium, 2 low, plus test remarks. The mediums, one low and the test remarks are fixed, each with a test that failed first. The high one and one low are the two decisions above.

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/networkAssets` | 6 files, 228 passed |
| Web guards (`src/lib/__tests__ src/lib/i18n src/locales src/components/networkAssets`), 2 shards | 57 files, 881 passed; 56 files, 1207 passed, 1 todo |
| `tsc --noEmit -p .` in `apps/web` | exit 0 |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck (`@breeze/api`) ran out of memory and was killed, so it has no result and is left to CI. The typechecks of web and shared, ESLint and all script contract tests passed |
| 20 hand-made faults in copies of the new files | all caught; run before the review fixes, not repeated |
| Chromium, throwaway page with sample data, 390 and 1280 px | range editor, chip and printer state editor work; no sideways scroll |

Seen red first: 5 test files, at first only because the modules did not exist; one case for a site list with no sites; 8 tests for the review findings.

## Refused calls

None. The comment `@strix-security review` was sent with only that text, but a footer line was added to it automatically. Check that the review started; if not, post the text again by hand.

## Not verified

- The parts in the real pages or against a running API.
- Left to CI: the full web suite, API suites and API typecheck, contract and integration suites, e2e.
- Languages other than English in a browser.

## Private note for the orchestrator

None.

## Release note

None for this PR: nothing is visible until a later wave mounts it.
