# Small places after the walks

Branch `fix/small-places-after-the-walks`, from `origin/fix/shared-parts-joined-58` (0c48aad60e). Web only: no API code, no migration. No pull request is open.

| # | Point | Result |
|---|---|---|
| 1 | Messages over windows on a phone | **Fixed now.** Below 640 px a message stands where it covers neither the head nor the buttons of an open window, nor the docked bar for several rows |
| 2 | "Add status" in two lines at 1280 px | **Fixed now**, also "New form" beside it, which broke in the same way in French, Italian and others. Priorities, work types and categories read as fine: priorities have no such button, the other two forms wrap as a whole |
| 3 | `/contracts/<id>#signed-agreements` | **Was fixed already:** `contracts/ContractWorkspace.tsx`, about line 189; held by `ContractWorkspace.agreements.test.tsx` |
| 4 | (given to somebody else) | **Left** |
| 5 | `/admin/system?tab=` | **Was fixed already:** `admin/system/SystemPage.tsx`, lines 18–47; held by `SystemPage.test.tsx` |
| 6 | "Recently visited" in the search window | **No longer stands.** `CommandPalette.tsx` (`oncePerPage`, `listedName`, `recentPageItems`): one entry per page, and an address is never the text |
| 7 | "Wake" is red; the long import button | **"Wake" fixed now. Head left:** it stands in `DevicesPage.tsx`; the lines are below |
| 8 | Two buttons "Add" in the backup profile | **Was fixed already:** `backupTabPrimitives.tsx:112` names the button after its field; all four lists in `BackupProfileEditor.tsx` pass the name |
| 9 | A tile without a number in the overview of a site | **Fixed now.** Three destinations never have a number (tickets of the organization, network map, custom fields): plain links under the tiles |
| 10 | The open entry half under the lower block of the sidebar | **Fixed now** |
| 11 | One scope, three names | **Fixed now on the pages of templates**, in 8 languages. Other pages: decision 1 |
| 12 | Mail addresses break inside a word | **Fixed now** in the three lists of requests: account deletion, trust center, portal access. The list of requests of agreements already cuts them with a tooltip |
| 13 | Darker head of the actions column | **Left, still stands** (`ListTable.tsx:336`); the line is below |

One commit for each point that was changed, and one more for point 1 after the review.

## Deviations

1. **Point 1, tall windows.** Where a window leaves no room above or below, the message stands in its middle and can lie over a field there. It never lies on the title or the buttons.
2. **Point 1, what was measured.** The window for sending an invoice was the real one. The one for assembling an invoice was a stand-in with the same size classes.
3. **Point 7.** Only the color and the place in the menu change; waking several devices still asks first. For "all matching devices" the question is now drawn as a warning, no longer in red. "End maintenance" is red too and was not in the brief, so it stays.
4. **Point 9.** A tile whose number could not be read, or that the server does not give for lack of a permission, stays a tile. The test that fixed the old order of two tiles was changed to the new order.
5. **Point 11.** The grey words "Partner-wide template" beside the choice "All organizations" are gone, with their key in 8 languages. The page of one agreement template shows one chip, as its list does, in place of `ScopeBadge` plus text: `ScopeBadge` is shared and says "Partner-wide" everywhere.
6. **Point 12.** `break-all` became `break-words` with a break offered before the `@`. The column is now at least as wide as the longer half of the address; a table with a very long domain can scroll sideways earlier.
7. **The branch of this handoff** has more than one commit, because it was pushed while the work ran and nothing was force-pushed. Each commit holds this file alone.

## Checks

- **Web tests:** 1,416 files ran: every test file of the folders `shared`, `settings`, `devices`, `sites`, `layout`, `agreements`, `clientAi`, `deliverables`, `admin`, `trustCenter` and `tickets`, all of `src/locales` and `src/lib/i18n`, and every web test that reads from disk (243 files). 1,415 passed, 1 failed (26,121 tests passed, 2 failed). The failing file was `Toast.phone.test.tsx`: it was changed while the run was going, and the run had the new tests with the code from before them. On the final state that file and its neighbors pass: 8 of 8 files, 159 tests.
- **`npx astro check`:** 0 errors, 0 warnings in 7,309 files.
- **`pnpm pre-pr`:** 81 passed, 1 failed. The failure was `golangci-lint`, because the header `pcap.h` was missing on the machine. With `libpcap-dev` installed, the same check alone reports 0 issues. Nothing under `agent/` is changed.
- **API, contract and integration tests:** not run, because no route or service is changed.
- **Review:** one reviewer, one round, four findings. Two were right and are fixed (messages after a page change; a window measured while it comes in). Two are left and recorded as deviations 5 and 6.

### Seen red, for the right reason

- Point 1: 6 of the first 8 tests (the place stayed the fixed one). After the review 2 more: a window that opens after a page change, and one measured while it still grows.
- Point 7: 2 tests (`wake` was `destructive`).
- Point 9: 1 test (there was no row of links).
- Point 10: 2 tests (the menu did not scroll; also not after an area had opened).
- Point 11: 16 tests: the names in each of the 8 languages, the sentences around them, and 7 pages.
- Point 12: 3 tests, one for each list (no break before the `@`).

### Measured before and after, in Chromium

- Point 1: 360 and 390 px wide, 640 and 740 px high, plus 1280 × 800; one and three messages, shown before and after the window opens; invoice, tall window, medium window, question, drawer, bar. Title, buttons or bar were covered in **40 of 120** positions before, in **0 of 120** after. 1280 px is unchanged.
- Point 2, at the 976 px that a 1280 px window leaves: "Add status" was 52 px high in English, French and Italian; it is 32 px (one line) in all 8 languages. "New form" likewise.
- Point 7, head of Devices, a stand-in with the real words: with the long label the title takes two lines (61 px) at 976 px in German, French, Italian and Portuguese, and one (31 px) with the short label. At 1232 px (a 1536 px window) the long label fits.
- Point 10: "Contracts" open at 1280 × 560, 620 and 720: whole in view, the page did not move. At 900 it is in view already and nothing scrolls.
- Point 12, a column of 170 px: `firstname.lastname@customer.exam | ple.com` before, `firstname.lastname | @customer.example.com` after.

### Not checked

- No running product with data: everything above ran on single components. See the list below.
- The row of links of point 9 has been tested, not looked at in a browser.

## To look at in a browser

1. Phone, 360 px: open an invoice that is a draft, choose Send, and cause a message (for example save the invoice just before). Title and buttons stay free. Data: one draft invoice.
2. Phone: open a rule or any other drawer and save it with an error. The message stands in the middle, off the buttons. Data: none.
3. Phone: tick two devices and run an action. The message stands above the bar. Data: two devices.
4. Phone: cause a message, go to another page at once and open a window there. The message moves off it. Data: none.
5. 1280 px, Settings → Ticketing → Statuses, in English and French: "Add status" is on one line. Data: none.
6. Devices, tick one that is offline: "Wake" is not red, stands before the red entries, and still asks when several are ticked. Data: two offline devices.
7. Overview of a site: under the tiles stand the tickets of the organization, the network map and the custom fields as links. Look at 360 px too. Data: a site; a user with all permissions, then one without `topology:read`.
8. 1280 × 720, load `/contracts` anew: "Contracts" is whole in view. Scroll the menu, go to another page: the menu stays where it was. Data: none.
9. Agreement templates, AI for Office templates, deliverable templates and ticket checklists: each says "All organizations". Data: one template for all organizations and one for a single organization on each.
10. Requests for portal access with a long address, at 1280 px: it breaks before the `@`. Data: one open request with a long address.

## Decisions for the owner

1. **"Partner-wide" and "All orgs" on the other pages.** Scripts, software, security, peripherals, device groups, monitoring, flows, reports, webhooks and more still use them, and the shared `ScopeBadge` says "Partner-wide" (`common:shared.scope.partnerWide`). *Recommendation:* say "All organizations" there too, in one change of its own that starts with the key of `ScopeBadge`. Until then an agreement template and a script name the same scope differently.
2. **"End maintenance" in red.** It takes nothing away either. *Recommendation:* treat it like "Wake": one more id in `confirmFor` in `deviceActions.ts`.
3. **Mail addresses outside the lists of requests** still use `break-all`: `settings/OrgPortalUsersEditor.tsx:387`, `clientAi/SessionsTab.tsx:346`, `ticketImport/CreatedContactsPanel.tsx:157`. *Recommendation:* use `MailAddress` there when those files are next open.

## Lines for files of others

**`apps/web/src/components/devices/DevicesPage.tsx`, about line 2241** (the long import label only from 1536 px):

```tsx
<span className="2xl:hidden">{t('devicesPage.importFromRmmShort')}</span>
<span className="hidden 2xl:inline">{t('devicesPage.importFromRmm')}</span>
```

and "below xl … up to xl" in the comment above it becomes "below 2xl … up to 2xl".

**`apps/web/src/components/shared/list/ListTable.tsx:336`** (the same shade as the rest of the head, still opaque over what scrolls under it; not tried in a browser):

```tsx
<th scope="col" className={cn('px-3 py-3', STICKY_END, 'bg-card bg-linear-to-r from-muted/40 to-muted/40')}>
```

**`apps/docs/src/content/docs/features/contracts.mdx:242`:** "owned by **All organizations (partner-wide)**" becomes "owned by **All organizations**".

**`apps/docs/src/content/docs/features/agreements.mdx:123`:** "Managing partner-wide templates additionally requires" becomes "Managing templates for all organizations additionally requires".

## Release note

- On a phone, messages no longer cover the title or buttons of an open window, or the bar for several selected rows.
- **Wake** is no longer shown in red among the actions for devices. Breeze still asks before it wakes several devices.
- The overview of a site shows destinations that have no number as links instead of empty tiles.
- The open page is always in view in the sidebar after loading.
- Pages of templates now say **All organizations** everywhere for templates that every customer can use.
- Long mail addresses in lists of requests break at the @.

## Pull request text

**fix(web): small places after the walks**

Refs #14905

Small things that the walks through the product found, one commit for each.

- **Messages on a phone** cover neither the head and buttons of an open window nor the docked bar for several rows. The place is measured below 640 px, only while a message is shown (`useToastPhonePlace`). Measured in Chromium: 40 of 120 positions were covered before, none after.
- **Ticket settings:** "Add status" and "New form" stay on one line at 1280 px in all 8 languages.
- **Devices:** "Wake" is no longer drawn as destructive. The question before it stays.
- **Overview of a site:** destinations that never have a number are links under the tiles. Permissions and targets are unchanged.
- **Sidebar:** after loading, the open entry is scrolled whole into view, inside the menu only, until the user takes the menu over.
- **Pages of templates:** one name, "All organizations", for the scope that had three. `templateScopeNames.test.ts` holds it in 8 languages.
- **Lists of requests:** mail addresses break before the `@` first (`MailAddress`).

No API change, no migration, no change of who may do what.
