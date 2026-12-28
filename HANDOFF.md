# Handoff: partner settings, organization settings, settings home

- **PR:** #15524, https://github.com/LanternOps/breeze/pull/15524
- **Branch:** `fix/partner-and-organization-settings-say-more` → `main` (`Refs #15009, #14905`)
- **State:** open, not merged. Six pages, one commit each, then docs and review fixes.

## Findings

| Page | Finding | Result | Note |
|---|---|---|---|
| `/settings/partner` | F7 date and time format | fixed | Both fields name report PDFs and the emails that send reports (corrected in round 2); the docs page too |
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
| | F17 currency and payment settings | fixed | Waits while the summary is read; retry when a read fails (round 2: can then be confirmed) |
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

1. **Date and time format** have an effect only in report PDFs and in the emails that send reports. Use them on pages and in other emails, or keep them as report settings?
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

## Round 2

Reviewed at `9291bbd012`; all ten points are done in `9defcdffe8` on the same branch and PR.

| Point | Result | Seen red first |
|---|---|---|
| 1 Model drawer counts as unsaved when opened | Fixed. The three defaults are compared one by one; `budgetThinking` is no change and goes along in a save | Yes: other key order, unknown option, save |
| 2 Date and time format text | Fixed in 8 locales and `regional-settings.mdx`: "Used in report PDFs and in the emails that send reports." | Yes |
| 3 Section picker on a phone | Fixed. Contacts goes through the page's question, then `navigateTo`. The partner page's link items go through `navigateTo`, which asks the site's question | Yes: one question, Cancel keeps, Discard leaves |
| 4 Decimal comma | Fixed. "2,50" is taken. "10,000" is refused, and the reason stands beside the prices in both drawers | Yes |
| 5 Precision of a price | Fixed. Six decimals of a cent; untouched prices keep the stored value; a price that would round to 0 is refused with the smallest price allowed | Yes |
| 6 Currency change after a failed preview | Fixed. Says that the effect could not be read, offers Retry, Confirm is on. Confirm stays off while reading | Yes |
| 7 Approval Security on an archived organization | Fixed. Guarded as on any other organization | Yes |
| 8 Remote tool name or key of only spaces | Fixed. Refused only when that field was changed; an empty one is still refused | Yes |
| 9 Test with the real email template editor | Added | Yes, with `useUnsavedForm(dirty)` taken out of the editor (the behaviour itself was there) |
| 10 "Add provider" at 390 px | Fixed. The button goes below the heading. The heading rows also wrap now, because French still ran past the edge | Yes: class test, and 397 px wide on a 390 px page before, 390 after |

**Choices made**

- No helper for a decimal comma was on `main`, so the rule is in `modelPrices.ts`. A comma before exactly three digits is refused also for "1,234", because it can mean thousands. "0,125" is taken.
- `1e3` and `0x10` were taken as prices before and are now refused.

**Checks**

| Check | Result |
|---|---|
| Red run before the fixes | 28 failed / 244 passed |
| Folders changed, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` | 491 files, 7,988 passed, 1 todo |
| `pnpm pre-pr` (contracts, ESLint, `astro check`) | 59 passed, 0 failed, 0 skipped |
| Remote access section in Chromium at 390, 1024, 1280 px in en, de-DE, fr-FR, tr-TR, rendered on its own | Nothing passes the edge of the page |
| Newest `main` | Already merged when the last commit was pushed |

**Not verified**

- Apart from the remote access section, no round 2 change was opened in a browser. Worth a look: the phone picker with an edit open, the two price messages, and the currency panel after a failed read.
- No second reviewer read round 2.
- Playwright was not run. The page objects for the model drawer and the currency panel keep their test ids.
- Whole web unit suite, API unit suite, integration suites: left to CI.
- The new translations were not read by a native speaker.
