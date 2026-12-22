# Handoff: wave C2a (#14899), organization record on the shared record layout

- **PR:** #15044, https://github.com/LanternOps/breeze/pull/15044. Open, not merged; CI not watched.
- **Branch:** `feature/14884-shared-ui-parts/wave-14899`, tip `8d30ecbca1`. Main had not moved at the last push.
- **Scope kept:** the page's folder, its tests, its locale block and the baseline line. `components/shared/record/` is unchanged. No API change was needed.

## Release note

None (the plan says none for C2a).

## Links and tests

Test: "every link to the organization record opens its tab and keeps its hash" in `OrganizationRecordPage.layout.test.tsx`. Some rows call the link builder; the others use the same address written out, so a later change in those callers would not fail this test.

| Link on main | Opens |
|---|---|
| `EntityLink`, the organizations board and account table, the command palette, search results, the device page's breadcrumb (no hash) | Overview |
| A Wisp link to an organization | Overview |
| Command palette, one entry per tab | that tab |
| Organization switcher | Overview, `#sites`, `#billing` |
| Board readiness repairs | `#sites`, `#devices`, `#contacts`, `#billing` |
| The device page's Devices breadcrumb | `#devices` |
| The site record's tickets link | `#tickets` |
| Autopay list; the organization settings' old Contracts and Contacts tabs | `#billing`, `#contacts` |
| Device header, device asset record, start-recipe form, organization billing settings | `#contacts` |
| Portal preview | `#documents`, `#service` |
| Trust requests and declaration reminders | `#trust` |
| A contact's verification | `#contacts/<id>/verification` |
| A filtered Devices tab | `#devices&devices.page=…&devices.class=…` |

## What a user notices

- Breadcrumbs, Organizations → name.
- Status and type pills sit under the name.
- Button order: Send message, Ask AI, Settings, Work in this org, More (now a "…" icon). Settings is a real link. Merge is red, below a separator.
- A refused read says there is no access, with a link to the list and no Retry. A failed read shows the server's message. A malformed address gives a link to the list and no Retry.
- An unavailable tab in the address becomes `#overview` in place. Switching tabs keeps the Devices tab's filter.
- Archive and Restore no longer flash the skeleton. The archive dialog keeps its result, including the purge date. The open tab reads again afterwards.
- A failed background re-read shows a notice.
- On a phone the tabs scroll sideways.
- Archive, Restore and Merge ask the same questions as before.

## Lost or moved

- Gone: the building icon beside the name, the header's bottom border, and the sentence "Check your connection…" on a failed read.
- The inactive and sign-in-scoped cards use a second-level heading instead of a first-level one, because `EmptyState` allows levels 2 to 4.
- If the page has already answered "not found" and an inactive organization's row reaches the client afterwards, the page does not switch to the inactive card until it is reloaded. This should be rare.
- Now unused, left in place because only this wave's locale block may change: `orgRecord.loading`, `orgRecord.notFound.*`, `orgRecord.error.description`, `orgRecord.actions.more`.

## What the shared layout lacks, and the workaround in the page

1. **Tab ids.** `RecordPage tabs` always prefixes them, and an existing test asserts `tab-<id>`. The page passes `body` with `RecordTabs testIdPrefix=""`. A tab id prefix prop on `RecordPage` would remove this.
2. **Scope line id.** The Work in this org button must be described by the scope line, but the shared line has no id and the shared primary button only describes a blocked reason. The page draws both, so this button is not the layout's `primary` action.
3. **Status pill text.** `StatusPill` adds a hidden "Status:", and an existing test asserts the exact text "Active". The page draws its own pill.
4. **More menu keys.** `ActionMenu` does not answer ArrowDown or Escape on its trigger, which existing tests require. The page wraps it in `OrgMoreMenuKeys`.
5. **Settings and Send message** stay visible buttons, because existing assertions expect them there and not under More.

## Review summary

Review run: in-session reviewer subagent. One medium finding, fixed: after Restore the open tab kept its archived-era read. Four low findings: one weak test fixed; the late store row, the heading level and the unused locale keys accepted (all described above). No findings on scope, hash, request pinning, actions or translations.

## Checks

| Command | Result |
|---|---|
| `npx vitest run src/components/organizations src/lib/orgLinks src/lib/orgReadiness src/components/layout/CommandPalette orgSwitcherDestinations src/lib/__tests__ src/locales src/lib/i18n` (web) | 147 files, 2,546 passed, 1 todo |
| `npx eslint src/components/organizations/record` (web) | clean |
| `npx astro check` (web) | 0 errors, 0 warnings |
| `npx vitest run contract` (API) | 284 files, 9,464 passed, 3 skipped |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped |

**Seen failing first:** run against the old page, the new page tests gave 14 failures and 46 passes. The Archive and Restore tests failed there too, once their stubbed answers were slowed down. The test that the open tab reads again after Restore failed before its fix. The new header tests were written alongside the code and were not seen failing.

**Existing tests:** `OrganizationRecordPage.test.tsx` is untouched. In `OrgRecordHeader.test.tsx` only the harness changed (import, wrapper component, one dropped prop); its assertions are the same.

**In Chromium, with a stubbed API, at 375 and 1280 px:** loaded, More menu open, another tab, a deep link, no access, error, not found, inactive and archived. Every state drew as expected, with no page errors and no sideways page scroll. At 375 px the header stacks and the buttons wrap onto two lines. These shots were taken before the last fix, which only restarts the open tab after Archive or Restore.

**Not verified**

- The full web and API suites, the integration suites and the API typecheck: left to CI
- The Playwright E2E spec for this page, and the page against a real API
- A screen reader, and browsers other than Chromium

`pnpm pre-pr` includes the web typecheck and web eslint; both passed. Before the change, the page's folder and the guard gave 15 files, 279 passed.

## Refused calls

None. The PR and both comments were accepted on the first try.

## Decisions for the owner

1. Should `RecordPage`, `RecordHeader` and `ActionMenu` gain what items 1 to 4 above need? I worked around them in the page, as the brief asked.
2. Should the unused `orgRecord` locale keys go in a later cleanup? Left in place.
3. `docs/agents/ui-coherence.md` section 7 still counts this page among the records off the shared layout. Not edited, to avoid collisions with the other waves.
4. Step 4 of `organization-record.spec.ts` expects a move to `/` after Work in this org, while the page stays on the record. It looks out of date; I neither ran nor changed it.
