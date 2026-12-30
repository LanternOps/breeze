# Handoff: record pages, third part

Branch `fix/record-pages-third`, tip `17a7ed7ac1`, from `origin/main` `85ec9ad880` (`main` had not moved at the last push). Pull request: none opened, as the brief asks.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1a | Device, Software | F27, uninstall question written by hand | fixed | Shared `ConfirmDialog`. It names the application and version, and says what happens on an offline device. |
| 1b | Device, Vulnerabilities; key rotation; monitor reset | F27, overlays written by hand | was fixed already | `DeviceVulnerabilitiesTab.tsx` and `security/RecoveryKeysPanel.tsx` use `Dialog`/`ConfirmDialog`; `DeviceMonitoringTab.tsx` uses `ConfirmDialog` (#15610). |
| 2a | Device, Peripherals | F16, policy names as plain text | fixed | The name opens that policy. Plain text for a person of the organization when the policy is for all organizations. |
| 2b | Device, Compliance | F16, the policy is not named | fixed in part, the rest needs the API | New column "Policy" with a link. Partner-wide and inactive policies are not in the answer and read "Unknown" with a hint. |
| 2c | Vulnerabilities, effective configuration, policy page | F16, plain names | was fixed already | CVE ids are links; `DeviceEffectiveConfigTab.tsx` links the policies it names; `configurationPolicies/page/PolicyHeader.tsx` links the parent policy. |
| 3a | Device, Software | F14, filters lost on reload | fixed | Search, publisher, type and page are in the address. |
| 3b | Device, Alerts, Performance, Storage, Vulnerabilities, event log | F14, filters lost on reload | was fixed already | The first four use `useTabFilters`; the event log keeps its period and source. |
| 4 | Organization, Contacts | F9, no search | fixed | By name, email and phone. The route has no search, so every contact for the chosen site and role is read first, up to 500. |
| 5a | Organization, Billing (agreements) | F19, view and filter lost on reload | fixed | `agreements.status` and `agreements.unlinked` in the address. |
| 5b | Organization, Tickets, contracts, invoices, quotes, Contacts, Documents, Activity | F19, filters lost on reload | was fixed already | `useRecordListAddress` for the billing lists (#15590); prefixed keys for the others. Activity is always newest first and offers no sorting. |
| 6a | Currency mismatches | Contracts F6, blocking drafts only counted | fixed in part, the rest needs the API | Each draft is a link, "Draft invoice (1)", "(2)". The answer has ids only, so no total or period. |
| 6b | Contract, currency problem box | Contracts F6 | was fixed already | `CurrencyBlockerList.tsx` names and links the invoices. |
| 7 | Network device, threshold panel | F13, no way to make an alert | fixed in part, the rest needs the API | The empty panel opens a new network check with the asset filled in. An alert on a polled value cannot be made anywhere. |

## Which pages to look at in a browser

| page | state that shows the change |
|---|---|
| `/devices/<id>#software` | More than 25 applications: filter, go to page 2, reload. Press Uninstall on an online and on an offline device. Also as a person without `devices:execute`. |
| `/devices/<id>#compliance` | One check from an organization's policy and one from a partner-wide policy. |
| `/devices/<id>#peripherals` | An active policy of the organization and one for all organizations, as partner staff and as a person of the organization. |
| `/organizations/<id>#contacts` | More than 25 contacts: search for one on a later page. Then an organization with more than 500. |
| `/organizations/<id>#billing` | Agreements: choose Pending, then "Unlinked only", reload. |
| `/contracts#tab=currency-mismatches` (currency mismatches) | A contract with at least two blocking draft invoices. |
| `/devices/network/<id>`, Monitoring | No thresholds, with and without network checks. |

Look at 390, 1024 and 1280 px: the new Compliance column and the Contacts search box change the width of their rows.

## Needs the API

- Compliance of a device: the policy name, id and owner for partner-wide and inactive policies. When the owner comes, the link should use `canOpenPolicy`, as the Peripherals tab does.
- Contacts of an organization: a search in the list route. The card could then drop the limit of 500.
- Currency mismatch report: number, total and period of the blocking draft invoices.
- Network device: a way to make an alert on a polled SNMP value.

## Left

- Outside the named parts: `DeviceEdrPanel.tsx` still has an overlay written by hand; the choices in `DeviceAnomaliesPanel`, `DeviceBootPerformanceTab` and `DeviceLogsTab` are lost on reload.
- None of the seven findings touched a part that other work owns.

## Decisions for the owner

1. **Contacts search limit.** Above 500 contacts the card says so and asks to narrow by site and role; it does not search a part. The limit is `SEARCH_MAX` in `ContactsCard.tsx`.
2. **Update and Uninstall are hidden** from a person without `devices:execute`; before, they were shown and refused.
3. **"Add a check" can stand twice** on a network device with no checks and no thresholds, once in each panel.
4. **Issue numbers in the commits.** Each commit has one or two of the five `Refs`. The brief did not say which finding belongs to which issue, so that split is a guess. The pull request text has all five.

## Review

Review run: in-session reviewer subagent

It read the diff at `dc56b19671` and ran nothing. No must-fix findings.

- Fixed in `17a7ed7ac1`: a possible "No contacts yet" while a search is taken off, a wrong French word for "policy", the row marked during an uninstall after a new report, the text for too many contacts, "email" in English, a reason code in a test, and missing tests for the search and the type filter.
- Not fixed: unnamed partner-wide policies on the Compliance tab (needs the API) and the double "Add a check" (decision 3).
- The fixes after the review were not reviewed again.

## Checks

All on `17a7ed7ac1`, the last code change.

| check | result |
|---|---|
| `vitest run` on `components/{devices,settings,contracts,agreements,shared,organizations/record}`, `lib/__tests__`, `lib/i18n`, `locales` | 980 files, 16254 tests passed, 1 todo. Includes `pageFilterFieldLabels.test.tsx`. |
| `eslint src` in `apps/web` | passed |
| `pnpm pre-pr`, complete | 61 passed, 0 failed, 0 skipped. Its typecheck of `@breeze/web` is `astro check`. |
| Search in `apps/docs/src/content/docs` for the changed controls | nothing to change |
| Search in `e2e-tests` for the changed controls | no spec needed a change |

Three baselines are one line shorter: `no-handwritten-list-search`, `no-locale-date-time`, `no-fixed-inset-overlay`.

**Seen red before the change:** 7 Software tests, 1 Compliance, 2 Peripherals, 5 Contacts search, 1 agreements, 2 currency mismatches, 1 threshold panel.

**Not seen red:**
- Written after the code: version and offline text of the uninstall question, the Apple choice after a reload, search inside a role, a later page of contacts that fails.
- Passed before the change too, as guards: the Apple choice ignored on another system, a contract's agreements staying local, foreign keys ignored in the organization's agreements, no link in the threshold panel without the permission.
- No test shows the brief "No contacts yet" or the row lookup after a new report; both come from reading the code.

## Not verified

- Nothing was looked at in a browser, so also not the layout at the three widths.
- No Playwright spec was run.
- Left to CI: the rest of the web suite, and all API, shared, agent and integration suites. Nothing outside `apps/web` changed.
- The translations were not read by native speakers.

Refused calls: none. Private notes for the orchestrator: none.

## Release note

Device, organization and contract pages: the Software tab and an organization's agreements keep their filters after a reload, contacts can be searched, and policy names and blocking draft invoices open what they name.

## Pull request text

Title: `fix(web): record pages keep their filters, name their policies and search contacts`

```markdown
Third part of the record page fixes. Web only.

Refs #14941, #15039, #14987, #15038, #14905

- **Device, Software:** search, publisher, type and page survive a reload and a copied link. The uninstall question is the shared dialog; it names the version and says what an offline device does with the command. Update and Uninstall stand only for a person with `devices:execute`.
- **Device, Compliance and Peripherals:** the policy of a check is named, and policy names open their policy.
- **Organization, Contacts:** a search by name, email and phone. The route has none, so the card reads every contact for the chosen site and role first; above 500 it says so instead of searching a part.
- **Organization, Billing:** the view and the unlinked filter of the agreements stay in the address.
- **Currency mismatches:** each blocking draft invoice is a link, for a person with `invoices:read`.
- **Network device:** with no threshold alert, the panel opens a new network check with the asset filled in, for a person with `alerts:write`.

## Evidence

- `vitest run` on the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n` and `locales`: 980 files, 16254 tests passed, 1 todo
- `eslint src`: passed
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (with `astro check`)
- 19 of the new tests were seen failing before the change

## Not verified

- Not looked at in a browser, also not at 390, 1024 and 1280 px
- No Playwright spec was run
- A check from a partner-wide or inactive policy reads "Unknown" in the Policy column: the answer does not name it

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburmtSy4iJVHZp4Z4Wx
```
