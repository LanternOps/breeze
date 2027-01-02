| Point | Result |
|---|---|
| LK9 (portal part) | **Fixed now.** `OrgPortalPreviewPanel.tsx` |
| RE21 | **Fixed now**, same commit as LK9 (same label and select) |
| LK10 (`FallbackListEditor`) | **Fixed now** |
| LK25 (`FallbackListEditor`) | **Fixed now** |
| LK19 (`DnsRecordsTable`) | "Verified" and "Failed" **fixed now**. Headings and "Pending" **were fixed already** (`text-muted-foreground`, readable on the base). See "Lines for files of others" 3 |
| LK21 | **Fixed now**, item and bundle |
| LK23 (`DeliverableTemplatesPage`, `TicketCategoriesPage`) | **Fixed now** |
| LK24 (my files) | White letters on the main colour **fixed now** in 8 settings files and 14 ticket files. None of the light badges named in the point are in my files |
| RE17 | **Fixed now**, groups and both choices |
| RE22 | **Fixed now** |
| RE23 | **Fixed now** |
| DV19 | **Fixed now** |

Branch: `fix/settings-narrow-and-dark`, from `origin/fix/shared-parts-joined-43`. 11 commits, one for each point (LK9 and RE21 share one). Only the web client, no migration, no new text in a language file. The branch was force-pushed while I folded corrections into their own commits; nobody else had pushed to it.

## Measured in a browser

Production build, before and after, with the made-up answers of `e2e-tests/narrow-windows` and long names, in Chromium. All at 360, 768, 1024 and 1280 (setup also at 375), English and German. Numbers are "content in visible width"; English and German are equal unless given.

| Place | Before | After |
|---|---|---|
| Portal preview | 1117 in 360, 1125 in 704, 1389 in 768, 1389 in 1024 | fits at all four |
| AI of a customer | 1054 in 360, 1062 in 704, 1326 in 768, 1326 in 1024 | fits at all four |
| AI provider (partner) | 1079 in 360, 1087 in 704, 1351 in 768, 1351 in 1024 | fits at 768, 1024, 1280. **470 in 360 is left**, from other files (lines 4) |
| Up / down / remove | 21x20 / 21x20 / 20x20 | 28x28 with a mouse, 44x44 with a finger |
| Catalog drawer, item | 682 in 359, 682 in 447 | fits |
| Catalog drawer, bundle | 1158 in 359, 1158 in 447 | fits |
| Deliverable templates | 563 in 360, German 587 | fits |
| Ticket categories | 448 in 360, German 514 | fits; the table scrolls in its own box |
| Setup step 3, German | button 58 px past the padding at 360, 43 px at 375 | 0 |
| Setup step 3, English | fits | fits, same layout as before |

The long names are made up, so the widths differ from those in the findings.

## Deviations

1. **RE22:** not exactly the tried classes. `flex-wrap` with `gap-2` also put the English buttons on two lines, where nothing was wrong. The two buttons now start from zero width (`flex-1 justify-end`) and take a line of their own only when they do not fit at their narrowest.
2. **LK21:** the list of customers also has `basis-28`, and the row may wrap. With `min-w-0` alone about 60 px were left for it at 360. There "Set" now stands on a second line; from 768 on it is one line.
3. **LK9:** the sentence above the list ("what … sees") also breaks. With a person who has only a long address it was 490 in 360 after the tried repair.
4. **LK23, ticket categories:** the row to add a category was too wide as well and may wrap.
5. **LK25:** number, name and badge stay together; the three buttons move to the next line when there is no room. With a mouse each row is about 8 px higher, which comes from the named sizes.
6. **LK24:** the green "Resolve" button (`TicketComposerZone.tsx:80`) keeps white letters: it is not the main colour (decision 1).

## Checks

All on the last commit.

- **Web tests:** 654 of 654 chosen files ran: all in `components/{settings,tickets,setup,organizations}`, `layouts` and `pages/settings`, and the 227 web tests that read source from disk. 653 files passed, 1 failed; 13693 tests passed, 2 failed, 1 todo. The rest of the web suite was not run.
- **The 2 failures are on the base as well:** `settings/PartnerSendingDomainTab.test.tsx`, "a test message is not sent twice" and "a test message whose result is not stored yet…". They expect `disabled`, the button has `aria-disabled`. They fail the same way on `fix/shared-parts-joined-43` without my commits.
- **`npx astro check`:** 0 errors, 0 warnings (7207 files).
- **`pnpm pre-pr`:** 79 passed, 1 failed. `golangci-lint` cannot compile here because the machine has no `pcap.h`; no Go file is changed.
- **Browser:** my 74 measurements on the final build, and `e2e-tests/narrow-windows` for settings, tickets and profile: 31 of 31 passed. `knownTooWide.ts` needs no change. The other pages of that spec were not run.
- **API, contract and integration tests:** not run, nothing under `apps/api` is changed.
- **Review:** one reviewer, one round, 4 findings: one repaired (a long model name fell below its number), two are lines 1 and 2 below, one is the row height that LK25 asks for (deviation 5).

## Seen red first

- `primaryButtonText.test.ts` (new): "are never white" listed 29 places. Its first version was red for a wrong reason (the helper does not know `white`), so I rewrote it before the repair.
- `DnsRecordsTable.test.tsx`: "verified (light, on page): 3.50:1".
- `TicketStatusesTab.test.tsx`: the German groups were "New" and "Open".
- `themeBootstrap.test.ts`: `SetupLayout.astro` did not hold the script.
- `BulkContactImport.test.tsx`: the panel did not hold the sentence of the message.
- The layout points have no unit test; the table above is their proof.

## To look at in a browser

Done by me with made-up answers: all layouts above, and screenshots of setup, catalog, portal, AI, categories and deliverables in both themes. Still open:

1. `/settings/ticketing#statuses` in German: the groups say "Neu", "Offen", "Ausstehend". Open "Add status" and edit one: the choice says the same. Needs one status of your own.
2. A ticket in the dark theme: dark letters on "Send reply"; the internal note keeps its own colour. Needs one open ticket.
3. A partner's sending domain with DNS records in the states verified, pending and failed, in both themes.
4. `/settings/organizations/[id]`, contacts import: import a file whose people are all linked already. The yellow message and the panel say the same sentence.
5. `/settings/ticketing#categories` at 360 on a real phone: swipe the table sideways, and edit a category.
6. AI provider on a tablet: change the order of two spare models with a finger. Needs two fallback models.
7. `/setup` with the system in dark mode: no light flash.

## Decisions for the owner

1. **White letters on the green "Resolve" button** are weak in the dark theme. I recommend `text-success-foreground`, as `DESIGN.md` has it. I left it because the point is only about the main colour.

## Lines for files of others

1. `apps/web/src/locales/fr-FR/tickets.json`, `ticketsPage.status.open`: "Ouvrir" is a verb, should be "Ouvert". `tr-TR/tickets.json`, same key: "Aç" should be "Açık". Same in `ticketFeed.status`, `ticketQueueList.status` and `ticketWorkbench.status`. These words were wrong before; RE17 now shows them on the statuses page too.
2. `settings/TdSynnexEcExpressPanel.tsx:388,511`: `text-white` to `text-primary-foreground`. It stands beside the two TD SYNNEX panels that are repaired.
3. `settings/sendingDomains/DomainStatusPanel.tsx:35-36`: `text-emerald-600` to `text-success-ink`, `text-amber-600` to `text-warning-ink`; the `text-amber-600` hints below it likewise. `:83` fades a domain that is being removed to 60 %, which makes every word in it weak; probably the source of the 2.29 in LK19 (inferred, not measured).
4. AI provider at 360, 470 wide: the sentence in the head of `PartnerSettingsPage.tsx` (`partner-settings-header`) with a long partner name, and the rows in `settings/aiModels/ModelsCard.tsx` (`ai-offering-row-…`). Probably `min-w-0 break-words` on both (not tried).
5. `/settings/ticketing#statuses` is 546 in 360 (German 557) with one very long status name: `TicketStatusesTab.tsx`, name cell. It was no point of this package, and `knownTooWide.ts` has it with 186.
6. Ticket settings at 1024 in German are 35 px too wide: the tab strip (`ticketing-settings-tabs`), before and after.
7. `settings/TicketCategoriesPage.tsx`: default priorities ("High") are English in German, as in RE17 (`priorityConfig[…].label`). Not in the points, so left.
8. No documentation needs a change.

## Release note

Settings pages fit on phones, tablets and laptops: the customer portal preview, AI models, catalog prices for one customer, ticket categories, deliverable templates and the setup wizard. Main buttons of tickets and ticket settings are easier to read in the dark theme, and the setup wizard follows it. Ticket statuses show their core states in your language, and the contacts import gives one clear result.

## Pull request text

**fix(web): settings fit in the window and read well in the dark theme**

## Summary

- Portal preview, AI fallback models, catalog prices, ticket categories, deliverable templates and the regional setup step no longer push the page or drawer wide. Up, down and remove of the fallback models are 28 px, and 44 px on touch.
- Main buttons in tickets and ticket settings use `text-primary-foreground` instead of white, domain record states use the ink colours, and the setup wizard loads the saved theme before the first paint.
- Ticket statuses name the core states in the person's language, and the contacts import says the same in the message and in the panel.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the look of some settings pages, the setup wizard and ticket buttons

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [x] Manual testing: production build in Chromium at 360, 768, 1024 and 1280 px, in English and German, before and after, with made-up API answers

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: no setting is added, moved or removed; the count of places is the same before and after
- [x] UI coherence: no new page, table, overlay, tab strip, search box or formatter; the category table got a box that scrolls
