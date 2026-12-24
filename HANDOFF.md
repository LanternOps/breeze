# Handoff: devices behind a patch, and missing apps

PR: #15257, https://github.com/LanternOps/breeze/pull/15257
Branch: `feat/patch-devices-and-missing-apps`, base `main`.

## What was built

- F13: `patch.missing` in the device list's own query; the number of devices keeps its popup as a quick look and has one link "Open as a list" at every place that shows the number (patch list at every width, "Install … on" box). The Compliance tab is narrowed by `/patches#compliance&patch=<id>`.
- F18: Reinstall, Re-check, Dismiss on the Missing apps list, for a row and for ticked rows, sharing `components/devices/brokenInstallActions.ts` with the device page.

## Answers the brief asks for

- **Number against list:** compared on a real database for a partner user, one limited to organizations, one limited to sites, one with no sites, and organization users. They agree.
- **Places that turn the filter into device ids:** page, counts, targets ("all matching"), preflight and export compile the same query; each is tested with the new filter. A request without the `patch` projection, a group rule (`/groups`) and `/filters/preview` do not know the field and refuse it.
- **Index:** not needed. The plan test holds that a narrowed page reads at most one patch row per device. No migration.
- **Organization change, patch gone, patch nobody misses:** each has its own sentence; so has a link that names no patch.
- **Files to leave alone:** none was touched, and nothing had to be left out because of them.

## Review summary

Review run: in-session reviewer subagent. Five findings, all confirmed in the code and fixed, each with a test seen red first:

1. A plain click on "Open as a list" changed the address but not the tab: the link now claims its click.
2. A repair or re-check that was not queued was read as "may have been done": the API's two 503 answers now carry a code.
3. What was sent was forgotten when the tab was left: it is now kept until the device reports.
4. Failures were lost when the tab was left while sending: a message now says how many.
5. The focus was lost when the link was followed from the Patches tab: it goes to the list's heading.

Found later in the browser and fixed: at medium widths the number was plain text without the popup; right after sign-in the number could be read before the header had its organization.

## Checks

On a real PostgreSQL (`vitest.integration.config.ts`):

- `deviceListPatchMissing` (new, 10 tests): number, names and list agree for a partner user, a partner user limited to organizations, users limited to sites (also to none), and organization users; also with a ring, one organization, and a removed device. Targets for "all matching" of the bulk actions, preflight, counts and export reach exactly the listed devices; a request that does not know the field, a group rule and the filter preview are refused.
- `deviceListPatchQueryWork`: the narrowed page reads at most one patch row per device.
- All `deviceList*` and `patch*` suites: 84 files, 771 passed. After merging the latest `main`, the ones on patch rows, the number, broken installs and deferrals again: 10 files, 94 passed.

Unit:

- `apps/api`: all contract tests, 287 files, 9511 passed, 3 skipped; `deviceListQuery`, `patch*` services, `routes/patches`, `routes/devices/query*` and `brokenInstalls`: 73 files, 1506 passed; the suites next to the change again after the merge, 32 files, 628 passed.
- `apps/web`: `src/components/devices` + `src/components/shared/filter` 408 files, 6548 passed; `src/hooks`, `src/lib`, `src/locales` 342 files, 5549 passed, with 6 findings of the text guards fixed and those two files run again green; `src/components/patches` and `src/lib/i18n` after the merge, 67 files, 1156 passed.
- `pnpm pre-pr`: 59 passed, 1 failed. The one is the API typecheck: the process was stopped for lack of memory, so it gave no result. Run in parts instead, the API's running code (`tsconfig.src.json`) and the four API test files this PR touches typecheck without errors; the typecheck of all API test files is left to CI. The web typecheck and both lints passed.

Manual, in a browser against a local API and database: from the number to the list with a plain click (focus on the list's heading), reload, remove the filter, dark mode at 390 px without sideways scrolling; Reinstall on three devices with a choice of apps, two commands queued.
- `node --test .github/scripts/*.test.mjs`: every file passes as part of `pnpm pre-pr`; run on its own it was cut off by a time limit, so there is no separate total.

## Seen red first

- `patch.missing` unit tests (4 failed) and the real-database suite (unknown field 400; then number 5 against list 4 because of a removed device).
- Web, patch filter: 22 failed before the code. Missing apps and banner: 18 failed before the code.
- Review findings: 503 codes 4 failed; leaving the tab 3 failed; the link test fails without the claimed click and, separately, without the focus.
- Number at medium width 1 failed; reading the numbers again for the organization 1 failed.
- Exceptions, written after the code and not seen red: the chip's remove button, the page filter in "Not saved with the group", the banner's answer to a coded refusal, and the plan bound.

## Refused calls

None: every GitHub write was accepted.

## NOT verified

- The typecheck of all API test files (not enough memory here): left to CI.
- The whole API and web unit suites, and the integration suites other than `deviceList*` and `patch*`: left to CI.
- No real agent took part; a queued reinstall or re-check was only seen in the command table.
- The seven translations were not checked by native speakers.
- Keyboard and focus were checked for the main path (link, heading, remove button, dialog), not with a screen reader.

## Decisions for the owner

1. **Removed devices no longer count** in the number behind a patch and its names, because the device list does not list them. The other way would be to list removed devices.
2. **The update ring does not change which devices are "missing" a patch**, in the list as in the number. The ring stays in the address and applies to the rest of the tab.
3. **"Install latest" is not offered on the Missing apps list**: the brief names three actions. Where the earlier version is not known, the question says so and points to the device's page.
4. **"Install patches" on the narrowed list installs every approved patch a device is due**, not only the one named; a sentence above the list says so. Installing a single patch from there would be a separate piece of work.
5. **An unanswered reinstall or re-check stays blocked on the Missing apps list** until the device reports or the page is loaded again. The device's own page offers it again when it is reopened.
6. **The three actions sit behind "…" in the bar for ticked rows**, after the standard device actions, as the shared list does for every page's own actions.
7. At most 100 devices at a time on the Missing apps list, as for "Install patches".

## Release note

- **Patches:** the number of devices behind a patch now opens as a list. Choose **Open as a list** to see the devices missing that patch on the Compliance tab, select them and install. The address can be shared.
- **Missing apps:** **Reinstall**, **Re-check** and **Dismiss** can be used directly on the Missing apps list, for one device or up to 100 ticked devices.
- The number of devices behind a patch no longer includes devices that were removed from Breeze.
