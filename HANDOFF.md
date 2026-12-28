# Handoff: partner settings, organization settings, settings home

- **PR:** #15524, https://github.com/LanternOps/breeze/pull/15524
- **Branch:** `fix/partner-and-organization-settings-say-more` → `main` (`Refs #15009, #14905`)
- **State:** open, not merged. Six pages, one commit each, then docs and review fixes.

## Findings

| Page | Finding | Result | Note |
|---|---|---|---|
| `/settings/partner` | F7 date and time format | fixed | Both fields say "report PDFs only"; the docs page is corrected too |
| | F8 wrong remote tool, AI limit, devices | fixed | Named on the field; Save stops before the request |
| | F12 "Back to list" | fixed | Asks; leaving the section asks too |
| | F14 "Copied" and refused domain | fixed | A failed copy says so; the domain stays |
| | F15 prices in cents | fixed | Typed in dollars, sent as cents |
| | F16 drawers drop typed text | fixed | Close, Escape, and leaving the section ask |
| | F17 organizations with their own default | fixed, one part needs the API | See below |
| | F18 Network Topology "Beta" | left | The label comes from the maturity registry in `packages/`; owner decision |
| `/settings/organizations/[id]` | F10 Approval Security | fixed | Scope before the first field and after saving, with a link |
| | F12 unsaved Approval Security edits | fixed | Asks before the section changes |
| | F14 "Contract" card | fixed | Links to the customer's contracts |
| | F16 Pax8 limits | fixed, one part needs the API | Subscriptions: "shown of total" and "show more". Orders and products: says that the list is cut |
| | F17 currency and payment settings | fixed | Waits for the summary; retry when a read fails |
| | F18 "Inherit from partner" | fixed | Names the value and where it comes from |
| | F19 "Contacts", "Cloud tenants" | fixed | Marked as leaving the page; the header switch is said |
| `/settings` | F3 cards without description | fixed | 15 cards on today's `main` |
| | F4 search on `/settings/ai` | fixed | "No AI settings match your search." and a link to all settings |
| | F5 description | fixed | |
| `/settings/plan` | F2 "No limit" | fixed | "—" stays for a value that is not known |
| `/settings/custom-fields` | F6 two names | fixed | "Custom fields" everywhere; the form asks before typed text is lost |
| `/settings/office-addin-bindings` | F1 Microsoft tenant | needs the API | |
| Organization and partner settings | F18 browser's own box | fixed | `ConfirmDialog` |

## Needs the API

- **Office add-in bindings:** the list returns only the tenant identifier. A customer name or domain needs a new field.
- **Pax8 orders and products:** the reads return at most 100 orders and 200 products, with no total and no paging. The page now says the list is cut; opening the rest needs paging.
- **AI defaults of organizations:** where a surface also has role defaults, or a default whose connection is gone, the answer does not say which organizations are counted. The number then stays plain text.

## Decisions for the owner

1. **Date and time format** have no effect outside report PDFs. Use them on pages and in e-mails, or keep them as report settings?
2. **Approval Security** has no home at partner level. The link opens `/settings/partner#security`. Move the editor there?
3. **Network Topology "Beta":** drop the label? It is one line in the maturity registry (`topology_map`).

## Look at in a browser

| Page | State that shows the change |
|---|---|
| `/settings/partner#regional` | Notes under date and time format |
| `/settings/partner#ai-budgets`, `#remote-access`, `#defaults` | Type a wrong limit, tool address or device number, then Save |
| `/settings/partner#ai-provider` | Edit a model price; type in a drawer and press Escape, then browser Back; switch off a model in use |
| Partner e-mail templates | Change a template, then "Back to list" |
| `/settings/organizations/[id]` Approval Security | Note above the first field; change a tier and open another section |
| the same, General | Contract card, inherited link lifetime and devices |
| the same, Billing | Change the currency; block the impact read to see the retry |
| the same, Pax8 | Customer with over 100 subscriptions, and one with 100 orders |
| `/settings`, `/settings/ai` | Card descriptions; search "asset tag" on both |
| `/settings/plan` | A plan with a limit of "no cap" |
| `/settings/custom-fields` | Add form at 390 px, typed text and Escape; delete question |
| `/settings/office-addin-bindings` | Revoke question |

## Checks

| Check | Result |
|---|---|
| Folders changed, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` | 489 files, 7,952 passed, 1 todo |
| `pnpm pre-pr` (contracts, ESLint, `astro check`) | 59 passed, 0 failed, 0 skipped |
| Docs search for renamed controls | One wrong text, fixed (`reference/regional-settings.mdx`) |

**Seen red first:** partner page 40 failed / 324 passed; organization page 19 / 178; the other four pages 7 / 76; review fixes 12 / 264. The test for the Pax8 products notice was seen red only afterwards, with the notice taken out.

## Review

Review run: in-session reviewer subagent. Six findings, all fixed: a late read could replace a newer Approval Security form; the Pax8 order notice could never appear; browser Back dropped text in the AI drawers and the custom field form; the currency could be changed again during a change; an inherited lifetime cut by the partner's maximum was called the Breeze default; one help text did not match its control. The fixes themselves had tests but no second review.

## Not verified

- No browser and no Playwright run. Specs that use these pages were read and needed no change.
- Layout at 390, 1024 and 1280 px was not looked at.
- Whole web unit suite, API unit suite, integration suites: left to CI.
- Translations were not read by a native speaker.

## Refused calls

None. Both PR comments (review summary, security review request) were posted.

## Release note

Partner and organization settings now say what a setting affects, name a wrong value before saving, and ask before unsaved changes are lost.
