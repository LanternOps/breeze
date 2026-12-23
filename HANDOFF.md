# Handoff: pickers reach every choice, and four settings pages show what is stored

PR: #15135, https://github.com/LanternOps/breeze/pull/15135 (branch `fix/pickers-and-stored-settings`, base `main`, `Refs #14905`)

## Each point

1. **Pickers: done**, except for the compliance remedy's software picker (`SoftwareCatalogPicker.tsx`). That file is no longer on `main` (#14963 removed the remedy), so its point was left out.
2. **Routing rule whose category is switched off: done**, in the condition, the action, the list of rules and the result of "Test a ticket".
3. **Taxable in the catalog: done**, create, edit and list.
4. **Script authoring, three states: done.**
5. **Time report by domain: done**, with a link, because the report's `domain` filter covers all pages.

### Every picker

| Picker | Route | How it reaches everything |
|---|---|---|
| Automation: script | `GET /scripts` | The server's `search` (name, description), 300 ms after the last key; "Show more" reads the next 100 |
| Automation: software to deploy | `GET /software/catalog` | The same (`search` covers name, vendor, description) |
| Automation: notification channel | `GET /alerts/channels` | No search on the route: all pages when it opens, 100 at a time, up to 2,000; searched in the browser |
| Software policy | `GET /software-policies` | No search: all pages by `offset`, up to 2,000 |
| Peripheral policy | `GET /peripherals/policies` | The same |
| Parent policy (create page, copy dialog) | `GET /configuration-policies/eligible-parents` | The route gives the whole list in one answer |

A list that stops at 2,000, or that moved between two pages so that a row is missing, says how many of how many are here. A stored choice outside of what was read is named by one read by its id (scripts, software, both policy kinds). For channels, which have no such route, reading goes on until the name is found.

### Taxable: where it is used (checked in the code)

- A catalog line on a quote or an invoice copies the item's value when it is added.
- A contract line reads the item again for each invoice. When the item has no usable price in the invoice's currency, and for overage of an hour block, the contract line's own value counts. The page does not say this.
- A bundle added to an invoice: the parent line is always taxable, component lines never. The hint says that such a bundle is always taxable.
- A ticket part is always invoiced as taxable, also when it comes from the catalog. The hint says so.

### Time report: what the API would need to group everything

Either groups for each organization and domain, with the full count of devices (devices without a domain included) and paging by group; or a count for each domain in the `domains` part of today's answer. A filter for "no reported domain" would also let that group have a link.

## Requests before and after

| Where | Before | After |
|---|---|---|
| Script picker | `GET /scripts?limit=200` | the same; then `&search=<text>`, `&page=N` |
| Software picker | `GET /software/catalog?limit=100` | the same; then `&search=<text>`, `&page=N` |
| Channel picker | `GET /alerts/channels?limit=200` | the same; then `&page=N` until the end |
| Policy selects | `GET <list>` | the same; then `?limit=100&offset=N` until the end |
| Catalog item `POST`/`PATCH` | no `taxable` | `taxable` only when the box differs from the stored value (a new item: from the default `true`) |
| Routing rule save | full rule | unchanged |
| Script authoring saves | | unchanged; Retry reads only the partner route |
| Time report and exports | list filters | the same, plus `domain` after the new link |

## Release note

- Policy pickers now reach every script, software package, notification channel and policy, and keep showing the stored choice.
- Ticket routing rules show a category that was switched off.
- Catalog items can be marked as taxable or not taxable in the item editor.
- The AI script authoring page says when the partner ceiling could not be read, with Retry.
- The time report's domain view says that it groups one page, and links a domain to all its devices.

## Review summary

Review run: in-session reviewer subagent. No blocker; five findings.

- Fixed: the taxable hint left out ticket parts; focus was lost when "Show more" failed; a list that moved between two pages could miss a row without saying so; the organization's card of the script authoring page now shows the answer for the current organization only. Tests were added for the last three, for the result of "Test a ticket" and for an overlong domain.
- Not changed, see "Decisions": the case-sensitive search of the server; "Unavailable category" for organization users.
- Not changed, older than this branch: saving the partner ceiling reads the whole page again and drops unsaved edits of the organization's card.

## Checks

| Check | Result |
|---|---|
| Web: `configurationPolicies` and `src/locales` | 131 files, 2,297 tests passed |
| Web: guards (`src/lib/__tests__`), `src/lib/i18n`, `devices/time`, the settings suites of the catalog, script authoring and ticket routing | 92 files, 1,385 tests passed, 1 todo |
| Web: `src/components/settings`, complete (before the review fixes and the merge of `main`; the suites that changed after it are in the row above) | 251 files, 3,974 tests passed |
| API: `npx vitest run contract` (before the merge of `main`) | 284 files, 9,467 tests passed, 3 skipped |
| `eslint src` in `apps/web` | passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped (includes the web typecheck) |

**Seen red first:** 33 new tests failed for the missing behaviour before the change (183 passed). Not seen red, because they guard behaviour that already held: a late answer in the policy select, focus kept in the search, a routing rule saved without a category change, the three texts about rights, the domain dropped with the organization. The five tests added after the review were run against the code without their fixes: all five failed for the right reason.

## Refused calls

None.

## Not verified

- Nothing was looked at in a browser: pickers (keyboard, focus, long lists), the routing drawer and list, the catalog editor and list, script authoring, the time report.
- No request went to a running API; parameters and answers were read in the code.
- The translations were not read by native speakers.
- The whole web suite, the API unit suite, the integration suites and E2E were left to CI.
- Node was 22.24.0 here; the repo pins 22.23.4.

## Decisions for the owner

1. **Search and case.** The script and software searches both mind upper and lower case on the server. Before, the first page was searched in the browser without regard to case, so "chrome" found "Google Chrome"; now it finds nothing until the server's search changes. The brief says that another pull request changes the software one. **Does it change `GET /scripts` too?** Recommend merging that change first, or together with this one.
2. Organization users see "Unavailable category" also for a category that is only switched off, because the server sends them active categories only.
3. The catalog list marks only the exception, "Not taxable". The AI auto-fill does not set the box.
4. Bundles on invoices and ticket parts ignore the item's value. Is that wanted? This branch only says so on the page.
5. Pickers of routes without a search stop at 2,000 rows.
6. The link from a domain keeps the other filters.
7. A read of one notification channel by its id would save reading all pages to name a stored one.
