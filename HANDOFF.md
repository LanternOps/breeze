# HANDOFF: names on the device pages open what they name

Branch `fix/device-record-names`, tip `9f888dd0da`. No pull request was opened, as the brief asks.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Device record, Applied policies ("Effective configuration" in the brief) | rule 2, parent or source of a policy is text | fixed, one part needs the API | Parent, organization, site and group are links. Remainder: see "Needs the API" |
| 2 | Device record, Peripherals | rule 2, the deciding peripheral policy is text | was fixed already | `apps/web/src/components/devices/DevicePeripheralsTab.tsx:277`, the name cell of "Active policies" (`/peripherals#policies&policy=<id>`, text where the person may not open it); `DevicePeripheralsTab.test.tsx`, "the name of an active policy". Not changed |
| 3 | Device record, Compliance | rule 2, a check does not name its policy | fixed | `main` named only active policies of the organization itself. Policies for all organizations and inactive ones read "Unknown". Three additive fields in the API |
| 4 | Device groups | rule 2, a group's name opens nothing | fixed | Same address as the number on the row, text in the same case as the number |

## What was asked for and where it stands

- Finding 1: fixed in `DeviceEffectiveConfigTab.tsx`, `EffectiveRestrictionNotice.tsx` and the new `effectiveConfigSources.tsx`.
- Finding 2: was fixed already; nothing changed.
- Finding 3: fixed in `DeviceComplianceTab.tsx`, and in the API in `routes/policyManagement/helpers.ts` and `compliance.ts`.
- Finding 4: fixed in the name cell of `DeviceGroupsPage.tsx`.
- Docs changed: `features/configuration-policies.mdx`, `features/device-groups.mdx`.

## Needs the API (rest of finding 1)

A person of one organization sees the **parent** of a policy as text unless the answer says that the parent belongs to the organization. `loadPolicyOwners` in `apps/api/src/routes/configurationPolicies/resolution.ts` does not include `inheritedFromPolicyId`. The page already links the parent as soon as the id is in `policyOwners` (tested). The brief allows API changes only for finding 3, so this was left. It is a one-line addition plus a test.

## Deviations

- **Three API fields, not two:** `configurationPolicyId`, `configurationPolicyName` and `configurationPolicyOwner` (`organization` or `partner`). Without the owner the page cannot tell which names must stay text for a person of one organization.
- The server sends no name for a site or group as the source. The page reads each once (`GET /orgs/sites/:id`, only with `sites:read`; `GET /device-groups/:id`). If that fails, the level stands alone as before.
- Also linked, in the same sentences: the policy that replaced another one, the group of a restriction, and the peripheral policy of a device class.
- The table "Precedence" now scrolls sideways inside its frame; it was cut off before.
- `deviceTabReadErrors.test.tsx` and the auth mocks of the existing Applied policies tests were adapted, because the page now reads the signed-in person. One assertion in `DeviceEffectiveConfigTab.summaryAndChain.test.tsx` was narrowed: a row now links the policy that replaced it, so the test asks for the link by name.

## Release note

On a device's Applied policies and Compliance tabs, the policies, sites, organizations and device groups that are named open with one click, and each compliance check names its policy. On the Device Groups page, a group's name opens the Devices list with that group's devices.

## Decisions for the owner

1. **May a person of one organization open policies managed by the MSP?** `GET /configuration-policies/:id` now answers them read-only, but the device page's rule (`canOpenPolicy`) and the docs still keep those names as text. I kept the existing rule in all three places. Changing it is one function, but peripheral policies use the same one and need their own answer.
2. **Partner-wide group while one organization is selected:** the name is text, as the number beside it already is, because the list would show one organization's devices only. "View devices" stays offered there, as before.
3. **Add the parent to `policyOwners`?** See "Needs the API". I recommend it.

## What the next waves must know

- `Trans` mounts an element with children anew at each render, so a link inside loses the focus. Pass an element without children; `Slot` in `effectiveConfigSources.tsx` does this.
- "Linked: <name>" on an Applied policies card (update ring, software policy, backup profile) is still text. It was not in the findings.

## Look at in a browser (nothing here was seen in one)

1. **Device record > Applied policies**, device with policies assigned through its organization, its site and a group, one of them based on a parent: each card reads "via Site (Name)" and so on, and each name opens exactly that. "Based on" opens the parent. In "Precedence", the Level column names the source and "Replaced for ... by ..." links the winner. Also at 390 px: the table scrolls inside its frame, the page does not.
2. The same page signed in as a person of one organization: MSP policies and the organization are text.
3. **Device record > Compliance**, a device with a failing check of a policy for all organizations: the policy is named and opens. As a person of one organization it is text.
4. **Devices > Groups**: a name opens the Devices list filtered to the group, with the same number. With one organization selected, a group for all organizations is text. Tab order: checkbox, name, number. Long names at 390 px wrap.

## Review

Review run: in-session reviewer subagent. Four findings: three fixed test first (links in sentences lost the focus at each render; a partner-wide group opened the list of whichever organization the header stood on; a failed name read was silent and Refresh did not repeat it), one left because of the brief's API limit (the parent's owner, above). It found no tenant or server-render problem.

## Seen red first

- API unit: the three fields missing from the answer (1). Integration: the same for the own policy, the one for all organizations and an inactive one (3).
- Web: 12 tests, no link or name where the test asks for one. After the review 3 more: the focus, the partner-wide group, Refresh.
- The "is text" cases passed before the change too; they guard the permission rule.

## Checks

| Check | Result |
|---|---|
| Web tests: `src/components/devices`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk | 744 of 744 files, 13192 passed, 1 todo |
| API contract tests (`npx vitest run contract`) | 295 of 295 files, 9700 passed, 3 skipped |
| API unit tests beside the change (`src/routes/policyManagement*`) | 8 of 8 files, 80 passed |
| API integration: `deviceComplianceLiveRules` (3 new cases), `policyComplianceSiteScope`, `siteAggregateScope` | 3 of 3 files, 29 passed |
| API typecheck, `tsconfig.src.json` then `tsconfig.tests.json` | passed |
| `astro check` | 0 errors, 0 warnings |
| `eslint src` in `apps/web` | passed |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |

- Order: the contract, integration, API typecheck, ESLint and `pre-pr` runs were before the last merge of `main`, which changed nothing in this branch's own code. The web tests, the API unit tests and `astro check` ran again after it.
- The first web run had one failure: the clipped-tables allowlist still named the Applied policies tab, which no longer clips its table. The entry was removed.
- Docs search done; the two pages above were changed.
- Playwright: no spec uses a control that changed, so none was adapted. None was run.
- Refused calls: none.

## Not verified

- Nothing was seen in a browser, so the layout at 390, 1024 and 1280 px is from reading the code only.
- The complete API and web unit suites and the other integration shards were not run.

## Pull request text

fix(web): names on the device pages open what they name

````markdown
On the device pages, several policies, organizations, sites and groups were named as plain text. Each name now opens exactly what it names, where the person may open it.

Refs #14941, #14905

## What changes

- **Device record, Applied policies.** The parent of a policy, the policy that replaced another one, the group of a restriction and the peripheral policy of a device class are links. Each card and each row of the Precedence table also names the organization, site or device group the policy comes through, with a link to it. The Precedence table scrolls inside its frame on narrow screens and leaves the clipped-tables allowlist.
- **Device record, Compliance.** Each check names its policy, also a policy for all organizations and one that is not active now.
- **Device groups.** A group's name opens the Devices list with that group's devices, at the same address as the number on the row. Name and number are both text for a partner-wide group while one organization is selected.
- **API.** `GET /policies/compliance/device/:deviceId` has three more fields per row: `configurationPolicyId`, `configurationPolicyName`, `configurationPolicyOwner` (`organization` or `partner`). They are read in the caller's own context and are null for a policy the caller cannot read; the result itself stays.

The peripheral policies on the Peripherals tab were links already.

## UI statement

- Page types: tabs of the device record, and a list. No new page, table, overlay, tab strip, search box or local formatter.
- Shared parts used: `EntityLink`, `DeviceGroupLink`, `OrgName`, `deviceGroupDevicesHref`, `canOpenPolicy`.
- No new setting, noun or translation key. Four sentences changed their placeholder to a tag in all 8 locales.

## Evidence

| Check | Result |
|---|---|
| Web tests: `src/components/devices`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk | 744 of 744 files, 13192 passed, 1 todo |
| API contract tests (`npx vitest run contract`) | 295 of 295 files, 9700 passed, 3 skipped |
| API unit tests beside the change (`src/routes/policyManagement*`) | 8 of 8 files, 80 passed |
| API integration: `deviceComplianceLiveRules` (3 new cases), `policyComplianceSiteScope`, `siteAggregateScope` | 3 of 3 files, 29 passed |
| API typecheck, `tsconfig.src.json` then `tsconfig.tests.json` | passed |
| `astro check` | 0 errors, 0 warnings |
| `eslint src` in `apps/web` | passed |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped |

## Not verified

- Nothing was looked at in a browser, including the layout at 390, 1024 and 1280 px.
- The complete API and web unit suites and the other integration shards are left to CI.
- Playwright was not run. No spec uses a control that changed.
- The parent of a policy stays text for a person of one organization unless the API says the parent belongs to that organization; `GET /configuration-policies/effective/:deviceId` does not say that for a parent yet.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXG5B1gtVVHdwXQzcv2
````
