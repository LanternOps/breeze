# Handoff: organization record numbers

Branch `fix/organization-record-numbers`, from the newest `origin/fix/shared-parts-joined-15` (`edf514efbf`). `Refs #14905`.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Organization record, Overview | 3: "Open alerts" also opens resolved alerts | fixed | Opens active and acknowledged alerts. A click switches to this organization first. |
| 2 | Organization record, Overview | 3: parts of the strip are no links | fixed | Each device state, each alert severity group and "Awaiting customer" opens its own rows. Plain text when the tab is not open to the person. |
| 3 | Organization record, Overview, account row | 3: active contracts | fixed | Opens the contracts with the status Active. |
| 4 | Organization record, Overview, account row | 3: outstanding amount | left | It counts invoices in several statuses, and the invoice list filters by one status. It still opens the billing tab without a filter. |
| 5 | Organization record, Sites tab | 3: device number is plain text | fixed | Opens the devices of that site, the same link as on the Sites settings page. |
| 6 | Organizations list, Account data | 19: overdue invoices chip | fixed | Opens the billing tab of this organization with the invoices on Overdue. |
| 7 | Organization record, Overview, account row | 19: "N overdue" | fixed | Is now a link of its own, beside the amount. |
| 8 | Organization record, Contracts & Billing tab | 19: the filtered invoices stand below the contracts | fixed | A link that names one list's filter folds the lists above it. They stay loaded. |
| 9 | Organizations list, Account data | 19: invitations chip | fixed | The link stays. Its text now says that it opens the contacts. |
| 10 | Organizations list, Account data | 19: billing address chip | fixed | Opens `#billing` of the organization's settings. |
| 11 | Organization record, header | 19: billing address | was fixed already | Seen in the browser: "Add in Billing settings" in the record header. Nothing changed. |
| 12 | Organizations list | 20: restore tells two stories | fixed | Uses the shared helper. |
| 13 | Organization record, archived banner | 20: restore tells two stories | fixed | Uses the same helper, so it now has the longer text and the same reasons for a refusal. |
| 14 | Organizations list, import | 20: the import's part | left | `BulkOrgImport` is somebody else's. |
| 15 | Organization record, Tickets tab | 21: New ticket while service management is external | fixed | Shown only when service management is native. |
| 16 | Tickets page | 21: the same control | left | `TicketsPage.tsx` is somebody else's. |

- **3: open** - the outstanding amount (row 4) still opens all invoices.
- **19: closed**
- **20: open** - the import's part is somebody else's; the restore part is done.
- **21: open** - the Tickets page is somebody else's; the organization's tab is done.

## Pull request

None opened, as asked. The orchestrator opens it. Its text is below.

## What was asked and where it stands

Findings 3, 19, 20 (restore only) and 21 (the organization's tab only). All four are in the branch. Deviations and additions:

- The strip's tiles used to be one link each. Links cannot stand inside a link, so a tile is now a named group whose heading and numbers are links. `org-overview-stat-devices`, `-alerts` and `-tickets` are the groups; the headings have the test ids `…-link`.
- The repair target `settings` of the chips became `billingSettings`, and overdue invoices have a target of their own. `ReadinessChips.tsx` is unchanged.
- A restore without an answer: the list used to call it a failure, the record said that the result is not known. Both now say the second. The list then reads the organizations again and holds the next restore until that is done.
- The record now also explains a refusal because of a missing second factor and because the permanent deletion has started. Before, only the list did.

## What to look at in a browser

Needed: an organization with devices in several states, open and resolved alerts of several severities, a ticket in status Pending, one active and one draft contract, an overdue and a paid invoice, two sites, an unaccepted portal invitation and no billing address.

1. Overview, strip: press each number. The list must show as many rows as the number says. Go Back after each.
2. Overview, Open alerts, with another organization in the header: a click switches the header to this organization and shows open alerts only. The same with "open in new tab".
3. Overview, "N overdue": the billing tab opens with Contracts folded and the invoices on Overdue.
4. Sites tab: press a device number; the Devices page shows that site's devices.
5. Organizations list: press the three chips (overdue invoices, invitations, billing address).
6. Archive an organization and restore it from the list, then archive and restore it from its record: both say the same.
7. Archive a suspended organization and restore it: the message says that it came back as suspended.
8. Set service management to external: the organization's Tickets tab has no New ticket.
9. 390, 1024 and 1280 px, in German: the strip and the longer invitation chip wrap, nothing moves the page sideways.

## Review

Review run: in-session reviewer subagent

Four findings:

1. Race after a restore without an answer: an older list answer could take the next restored organization out of the list. Fixed, with a test.
2. If that second read fails as well, the list's existing error line stays without a Retry button. Left, see "Decisions for the owner".
3. A refusal that comes with status 200 would have been called "not known". Fixed, with a test. The route does not answer that way today.
4. `no-silent-mutations.test.ts` names both pages but not the new helper. Left, see "What the next waves must know".

## Checks

- Tests of `components/organizations`, `components/shared`, `lib` (with `lib/__tests__` and `lib/i18n`) and `locales`, and every web test that reads source from disk: 631 of 631 files, 11,056 passed, 1 todo, 0 failed.
- `pnpm pre-pr`, complete: 68 passed, 0 failed, 0 skipped. It includes lint of the changed files and `astro check` of the web app.
- Browser, real pages with made-up answers, at 390, 1024 and 1280 px: nothing moves the page sideways on Overview and on the billing tab, every link of the strip is at least 24 px high and wide, "N overdue" and "Offline" open the filtered lists.
- Docs: searched for the changed controls. No text describes them in a way that is now wrong, so nothing changed.

API: no check, no API file changed.

## Seen red

- 27 tests in 9 files before the pages were changed. They covered every number of the strip, the Sites number, the three chips, folding, restore texts on both pages and New ticket.
- After the review: "after a restore without an answer, the next one waits…" and "shows the reason of a refusal that came with status 200".
- `keyUsage.test.ts` failed once on the new helper, whose texts did not name their namespace. Fixed.
- **Not** seen red: the new tests in `orgLinks.test.ts`. The functions were written before they first ran.

## Refused calls

None.

## Not verified

- After the browser check the spacing between the numbers of the strip was widened to what it was before; the check was not repeated.
- Nothing ran against a real API. The browser check used the real pages with made-up answers, in English, light theme, at the three widths.
- That each list shows as many rows as its number was compared in code (count and list query), not with data.
- The alert links, the Sites link, the chips, both restores and New ticket were not pressed in a browser, only in tests.
- Playwright specs were not run. None of them uses a changed control, so none was changed.
- Translations other than English are machine-drafted.

## Decisions for the owner

1. **Outstanding amount.** Keep the link to the unfiltered billing tab, make it plain text, or let the invoice list filter by several statuses. Recommended: the filter, which needs the API (below).
2. **Folded lists.** A link to overdue invoices folds Contracts. A reload of that address does too. Recommended: keep.
3. **Error line of the organizations list.** It has no Retry while rows are on screen. Recommended: give it one, in a change of its own that also keeps the focus.
4. **What is left to do after a restore** comes from the server as an English sentence, in every language. Recommended: a code from the API.

## What the next waves must know

- `lib/orgLinks.ts` has the addresses: `devicesInStateHash`, `awaitingCustomerTicketsHash`, `overdueInvoicesHash`, `activeContractsHash`, `openAlertsHash`. Use them instead of writing a hash by hand.
- `components/organizations/restoreOrganization.ts` is the one place that restores an organization and says so.
- `src/lib/__tests__/no-silent-mutations.test.ts` says in a comment that restore goes through `runAction` in the page. It now does so in the helper. The guard looks for `fetchWithAuth` and the helper gets its sender passed in, so an entry for the file would find nothing. `restoreOrganization.test.ts` covers it instead. Only the comment is out of date.

Missing in the API:

- Invoices by several statuses: `GET /invoices` and the list's filter take one `status`. Needed: a comma-separated `status`, and `in` for the field in the list's filter.
- Restore: `recreateRequired` holds sentences. Needed beside it: `recreateRequiredCodes: ['agents_reenroll']`.

## Release note

On an organization's Overview, each number of devices, open alerts and open tickets now opens exactly those rows, and "overdue" opens the overdue invoices. Restoring an organization says the same on its own page as in the list, including what is left to do.

## Pull request text

fix(web): the numbers of an organization open their rows, and restore says one thing

~~~markdown
## Summary

- **Overview of an organization:** each device state, each group of open alerts and "Awaiting customer" opens exactly the rows it counts. "Open alerts" no longer shows resolved ones. Active contracts and overdue invoices open their filtered list. The device number on the Sites tab opens that site's devices.
- **Organizations list:** the chip for overdue invoices opens those invoices, the one for the billing address opens the billing settings, and the one for invitations says that it opens the contacts.
- **Restore:** the list and the organization's page use one helper and one text, with what is left to do, a suspended status and a withdrawn deletion. If no answer comes back, both say that the result is not known and read the state again.
- **Tickets tab of an organization:** New ticket is there only when service management is native.

## Linked Issues

Refs #14905

Not in this PR: the import's messages and the Tickets page.

## Merge Danger

**Door:** two-way

**Blast radius:** the organizations list and the organization record

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [x] Manual testing (describe below)

Evidence:

- Tests of `components/organizations`, `components/shared`, `lib` (with `lib/__tests__` and `lib/i18n`) and `locales`, and every web test that reads source from disk: 631 of 631 files, 11,056 passed, 1 todo, 0 failed.
- `pnpm pre-pr`, complete: 68 passed, 0 failed, 0 skipped. It includes lint of the changed files and `astro check` of the web app.
- Browser, real pages with made-up answers, at 390, 1024 and 1280 px: nothing moves the page sideways on Overview and on the billing tab, every link of the strip is at least 24 px high and wide, "N overdue" and "Offline" open the filtered lists.
- Docs: searched for the changed controls. No text describes them in a way that is now wrong, so nothing changed.

Not verified:

- No run against a real API; the browser check used made-up answers.
- Playwright specs were not run. None uses a changed control.
- The outstanding amount still opens all invoices: the list filters by one status.

Left to CI: the complete web suite, the API suites and the integration shards.

Translations for de-DE, es-419, fr-FR, fr-CA, it-IT, pt-BR and tr-TR are machine-drafted.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Page types: list and record. Shared parts used: `HashLink`, `SiteList`, `runAction`, the lists' own hash writers. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mhdk9X6GhoTkWoYFX2
~~~
