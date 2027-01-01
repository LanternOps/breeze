# Handoff: invoice, quote, contract and network asset use the shared record page

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Invoice | `InvoiceWorkspace.tsx` draws its own layout | fixed | `RecordPage`, pinned header |
| 2 | Quote | `QuoteWorkspace.tsx` draws its own layout | fixed | `RecordPage`, pinned header; `DocumentWorkspace` removed |
| 3 | Contract | `ContractWorkspace.tsx` draws its own layout | fixed | `RecordPage` with a body, no tabs; the create form (`/contracts/new`) keeps `PageHeader` |
| 4 | Network asset | `NetworkDeviceDetailPage.tsx` draws its own layout | fixed | `RecordPage`, three tabs; header in `networkAssetHeader.tsx` |

Branch `fix/record-pages-billing`, pushed. **No pull request was opened, as the brief asks.** None of the four was fixed already, nothing was left out, nothing needs the API.

## What was asked for and where it stands

- Baseline line out first, guard seen red, then the change: done for each of the four.
- Behaviour written down as tests that are green on the old code: done, first commit.
- Gone, no access and not read as three answers; a failed refresh keeps the page and says so: done on all four.
- Everything shown before is still there, the preview too: done, see "What moved".
- 390, 1024 and 1280 px: done with a mocked API, see "Look at in a browser".
- One commit for each page: done. Four small ones followed: fixes from the review, one key fix, one sentence in the rules document.
- Nothing changed under `apps/api` or `packages/`. `InvoicesPage.tsx`, `QuotesPage.tsx`, `ContractsList.tsx` and `SortableTh.tsx` are untouched.

## Pull request text

Title: `refactor(web): invoice, quote, contract and network asset use the shared record page`

````markdown
## Summary

- The pages of an invoice, a quote, a contract and a network asset draw their frame with the shared `RecordPage`: breadcrumbs, title with status, whose it is, actions, key facts, tabs, and the states loading, gone, no access and failed.
- "Was not found", "no access" and "could not be read" are three answers now, each with a way on. A failed refresh keeps what is on the page and says so there.
- Each page starts fresh for each id: an older answer, or a save of the record before it that ends late, never reaches the next one.
- The panel behind "Open Web UI" and "Other port" stays inside the window at 390 px and clear of the navigation at 1024 px.
- `DocumentWorkspace`, `NetworkDeviceHeader` and `NetworkDeviceSkeleton` are gone; nothing used them any more.

Requests, the actions offered per state and permission, the questions before an action, the guards for unsaved work, the keys in the address and the anchors are unchanged. They were written down first, as tests that were green on the old pages (first commit).

The shared layout gained small options, each off by default: `pinned` (header and tabs stay in view over a long document), `keepMounted` (a tab whose panel stays mounted, for an editor), and `className` and `title` of the status.

## Linked Issues

Refs #14987, #14905

Four of the ten record pages that were left. Six stay in the baseline.

## Merge Danger

**Door:** two-way (revert the PR; web only, no data, no API)

**Blast radius:** partner billing (the pages of invoices, quotes and contracts) and the page of a network asset

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [x] Refactor (no behavior change, apart from the states and the fixes named above)
- [ ] Documentation
- [ ] CI / build / tooling

## UI coherence statement

- Page type: record (rule 13), four existing pages, no new one. The contract is a variant without tabs (`recordRoots.ts`).
- Shared parts: `RecordPage`, its header, tab strip, states and refresh notice.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 2 tab strips, 4 page headers, 1 loading skeleton.
- New nouns in the copy: none. The network asset is called a network asset.

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the suites below, the rest is left to CI
- [x] Added new tests
- [x] Manual testing (below)

- `pnpm pre-pr`, complete, on the last code: 61 passed, 0 failed, 0 skipped. It includes ESLint and `astro check` of the web app.
- `npx vitest run src/components/billing src/components/contracts src/lib/__tests__ src/lib/i18n src/locales`: 312 files, 4407 tests passed, 1 todo.
- `npx vitest run src/components/devices src/components/shared`: 541 files, 9178 tests passed. After it only the key prefixes in `networkAssetHeader.tsx` changed; the tests of that page ran again and passed.
- Every web test that reads the source from disk: 200 of 200 files ran, 99 of them outside the folders above (that run: 158 files, 3391 tests passed).
- `npx eslint src` in `apps/web`: clean.
- Docs search in `apps/docs/src/content/docs` for the controls that moved: no text was wrong, nothing changed.
- No API check: nothing under `apps/api` or `packages/` changed.

Seen red first: the layout guard for each of the four pages after its baseline line was taken out; the new cases for gone, no access, not read, the frame and late answers on the old pages (invoice 5, quote 7, contract 5, network asset 4); the 9 cases that the review led to; the 2 cases for the place of the web page panel.

Looked at in Chromium with a mocked API at 390, 1024 and 1280 px: invoice draft, sent and gone; quote draft and sent; contract draft and active; network asset. Nothing pushes the page sideways and no control of the header is out of view. A long customer name and a wide table in the details of a quote did that before and no longer do.

**Not verified**
- No real API and no real data: the browser check used made-up answers.
- Playwright specs were not run. None of them uses a control that changed its test id or its place.
- The whole web suite is left to CI, as is everything outside `apps/web`.
- Print output was not printed: the preview tabs and their components are unchanged.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms (see "Not verified")
- [x] No secrets, credentials, or personal data included
- [x] UI coherence statement: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCuJMjG9AHGbT4hC6N
````

## Release note

The pages of an invoice, a quote, a contract and a network asset now have the same header as the other records, and each says clearly whether the record is gone, closed to you, or just could not be read. On a phone, the "Open Web UI" panel of a network asset stays on the screen.

## Decisions for the owner

1. **Pinned header on phones.** Invoice and quote keep title, actions and tabs in view while the document scrolls, as before. At 390 px that block is 300 to 330 px high (the old invoice page: 280 to 306 px). Kept, because the actions must stay reachable. Alternative: pin only the tabs below 640 px.
2. **Two contract actions are behind "More actions".** The shared header puts one action in front. That is "Send for signature"; "Edit" and "Record signed agreement" are in the menu. While the editor is open, "Done editing" is in front.
3. **After a failed read that can be tried again, the page offers Retry only.** The old pages also had a link back to the list there. This is the shared layout's own rule, held by its test, so I left it.
4. **The buttons of an invoice and a quote stay one group** beside the title and are not split into the layout's action list: that group holds Issue and Send back until the editor's saves have landed.

One private note for the orchestrator: `apps/web/src/components/devices/networkDevice/networkAssetHeader.tsx`.

## Deviations

- The shared layout (`components/shared/record`) was not in the list of files. It got small options, all off by default: `pinned`, `keepMounted`, `status.className`, `status.title`. Without them the two documents would have lost their pinned header or the editor's unsaved text. `StatusPill` got `title`.
- `ProxyConnectPopover.tsx` and `QuoteDetail.tsx` were changed too: a panel that opened outside the window, and two columns that widened the page.
- `docs/agents/ui-coherence.md` got one sentence about the two new options.
- A page now starts fresh for each id (`key`). In the app every record is a page load of its own, so nobody sees a difference.

## What moved, and where to

- All: the link "Back to ..." is now the first breadcrumb. In the states gone and no access it is a button.
- Invoice, quote: the notices (page may be old, automatic payment, revision, failed sending) moved from above the tabs into the open tab, at its top. Each still shows on every tab.
- Invoice: the customer of an issued one is the organization badge beside the status. Test id `invoice-workspace-denied` is now `invoice-workspace-forbidden`.
- Quote: the customer field of a draft moved under the title. A sent quote now names its organization in the header.
- Contract: organization, "Under agreement" and "From quote" are in the header card under the name.
- Network asset: type (with its icon) and approval are chips under the addresses; IP, MAC, manufacturer and NIC vendor have labels now; the organization is new. The question about approval and the key figures stand under the header card, above the tabs. A failed refresh, which only went to the console before, is said on the page.
- Browser tab: a draft invoice is named "Draft invoice".

## Look at in a browser

1. Invoice, draft with many lines: scroll, switch Editor, Preview, Detail with half-typed text in a line. The text is still there; header and tabs stay in view. Also at 390 px.
2. Invoice, issued from a contract and a quote: both links in the header, customer badge. A void one: its status is struck through.
3. Quote, draft: change the title and the customer, then Send. A revision draft: its notice on every tab.
4. Contract, active, as a person with all permissions: "Send for signature" in front, the other two under "More actions"; Edit, then "Done editing" in front; `#edit=1` after a reload.
5. Network asset, waiting for approval, with a web page found: Approve; "Open Web UI" at 390 and 1024 px; the "Open ports" figure jumps to its section.
6. Each page with an id that does not exist, and as a person without access to it.
7. Preview tabs: print one of each. Printing was not tried.

## For the next waves

- Six pages are left in the baseline: account deletion request, AI run, operator task, flow run, script proposal, tool source. The count in `ui-coherence.md` section 7 ("18 record pages") is older than that; I left it to avoid conflicts with other branches.
- A document with an editor: use `pinned` and `keepMounted`. The page keeps its own tab (`activeTab`, `onTabChange`) when its address has a form of its own.
- Give a page that reads by itself a `key` with its id, and do not compare the id in the answer with the one in the address: the address may be in capitals.
- A page test that mocks `stores/auth` needs `@/lib/authScope` mocked as well, for the organization badge. Without it every wait runs into its timeout.
- The path filter of vitest ignores capitals: `networkDevice` also runs `NetworkDevice*`.

## Review

Review run: in-session reviewer subagent. It read the whole diff and ran nothing. Eight findings:

- Fixed, each with a test seen red: a late save of the record before left the next one loading (contract, network asset); a refresh that failed before the first answer left the page loading (network asset); an id in capitals loaded forever (all four); a late failure replaced a good page (shown on the quote, same change on the invoice); a draft invoice named its customer twice; the agreement and an open dialog of one contract passed to the next (this one was there before).
- Left: Retry without a link to the list (decision 3).
- Left: a document's panel is no longer a tab stop of its own. That is how all panels of the shared layout work.

## Checks

- `pnpm pre-pr`, complete, on the last code: 61 passed, 0 failed, 0 skipped. It includes ESLint and `astro check` of the web app.
- `npx vitest run src/components/billing src/components/contracts src/lib/__tests__ src/lib/i18n src/locales`: 312 files, 4407 tests passed, 1 todo.
- `npx vitest run src/components/devices src/components/shared`: 541 files, 9178 tests passed. After it only the key prefixes in `networkAssetHeader.tsx` changed; the tests of that page ran again and passed.
- Every web test that reads the source from disk: 200 of 200 files ran, 99 of them outside the folders above (that run: 158 files, 3391 tests passed).
- `npx eslint src` in `apps/web`: clean.
- Docs search in `apps/docs/src/content/docs` for the controls that moved: no text was wrong, nothing changed.
- No API check: nothing under `apps/api` or `packages/` changed.

## Seen red

- The layout guard, for each of the four pages, with its baseline line taken out.
- The shared options: 5 of 7 new tests.
- New record cases on the old pages: invoice 5, quote 7 (one of them came from the review), contract 5, network asset 4. The late answer on the network asset was a real fault of the old page.
- The cases from the review: 9. The place of the web page panel: 2.

## Not verified

- No real API and no real data. The browser check used made-up answers in Chromium only.
- Playwright specs were not run. I searched them for the controls that changed: none needed a change.
- Printing was not tried. The preview components are unchanged.
- The whole web suite is left to CI.
- The translations were written by me and not read by native speakers.

## Refused calls

None.

## Round 2

Four points from the independent review, on the same branch. `main` was not merged, no pull request was opened.

| point | result | what changed |
|---|---|---|
| 1. Issue and Send wait for the read after the last save | fixed | `shared/useStaleRead.ts` knows the read that follows a saved edit (`readingSaved`): from its start until it, or a later one, has answered or failed. Both workspaces add it to the gate. `QuoteEditor.tsx` reports a read that it has put off (up to 300 ms) as pending, until the workspace counts it. The fields follow their own save only, as before. A failed read leads to "may be old", which holds the action. |
| 2. Accept on behalf waits for saves | fixed | `QuoteActions.tsx`: disabled while a save is pending or a field is not saved, with the hint under the buttons; `AcceptOnBehalfDialog.tsx` asks again at the confirmation, sends nothing if held, says why and keeps the text. Send now is unchanged. |
| 3. Focus under the pinned header | it did happen, fixed | `RecordPage.tsx`: the part that scrolls gets a `scroll-padding-top` of the measured height of the header plus 8 px, kept up to date when the header grows, and taken back when the page goes. |
| 4. Connect window on a low screen | fixed | `ProxyConnectPopover.tsx`: no higher than the space beside its button; its content scrolls. |

**Also fixed on the way**
- A read of the quote behind the open Accept window cleared what was typed in it. Its fields are now filled only when it opens.
- A change of currency on the Detail tab of a draft is read back under the same gate.

**Deviations**
- Accept on behalf is held like Duplicate (disabled), not queued like Send: it issues an invoice. A click does not cut the undo time short.
- The hint is the one of Send for a person who may send. For a person who may accept and not send it names Accept on behalf: 2 new keys, in all 8 languages.
- 8 px more than the height of the header: without them some fields stayed about 5 px under its edge, and the focus ring was cut.
- Duplicate and Revise use the same signal, so they too wait for the read after a save.

**Seen in Chromium (mocked API)**

| state | before | after |
|---|---|---|
| quote draft, 120 steps back with Shift+Tab, stops under the header | 93 at 390 px, 66 at 1280 px | 0 and 0 |
| quote draft, Alt+Down to the next block at 1280 px | block starts at 64, header ends at 288 | block at 296 |
| quote draft, the same at 390 px | 79, header ends at 384 | 392 |
| invoice draft, 108 steps back | not measured | 0 and 0 |
| network asset at 740 x 360, panel of Open Web UI (from, to) | -223, 190: its upper part was out of reach | 8, 190, Connect can be clicked |

**Seen red first:** 21 cases. Invoice 4 (`InvoiceWorkspace.saveRead.test.tsx`), quote 5 (`QuoteWorkspace.saveRead.test.tsx`), Accept on behalf 7, pinned header 2, panel 3.

**Checks**
- The tests asked for (`components/billing`, `components/devices/networkDevice`, `components/shared/record`, `NetworkDevice*`, the locales): 265 files of 265, 3836 tests passed.
- The other web tests that read the source from disk: 152 of 152 files, 3492 tests passed, 1 todo. Together with the run above: 200 of 200.
- `npx tsc --noEmit` (web): exit 0.
- `pnpm pre-pr`, after the last code change: 61 passed, 0 failed, 0 skipped.
- Left to CI: the rest of the web suite. Playwright specs were not run.
- No second reviewer subagent ran in this round; the diff was read once more in the session.

**To know**
- At 740 x 360 the pinned header of a quote draft takes 274 px, which leaves little of the document in view. Not part of this round; it belongs to decision 1 above (pin only the tabs on small screens).
- The panel of a port in the table "Open ports" is not fixed to the window: it scrolls with the page, and Connect was reachable at 740 x 360.
- The bar with the totals at the lower edge of a quote on a phone can still cover what gets the focus when stepping forwards. Not checked step by step.
- If the read after a save hangs for 10 seconds, a waiting Issue or Send is canceled with the existing text, which says that the changes are still being saved.

**In a browser:** change a quantity in a draft and click Issue or Send at once: the window shows the new total. Remove a line of a draft quote: Accept on behalf is held, with the reason below, until the undo time is over and the quote was read again. In a long draft, step back with Shift+Tab at 390 px. Open a network asset at 740 x 360 and press Open Web UI.

**Pull request text:** it changed. This one replaces the text above; the title stays `refactor(web): invoice, quote, contract and network asset use the shared record page`.

````markdown
## Summary

- The pages of an invoice, a quote, a contract and a network asset draw their frame with the shared `RecordPage`: breadcrumbs, title with status, whose it is, actions, key facts, tabs, and the states loading, gone, no access and failed.
- "Was not found", "no access" and "could not be read" are three answers now, each with a way on. A failed refresh keeps what is on the page and says so there.
- Each page starts fresh for each id: an older answer, or a save of the record before it that ends late, never reaches the next one.
- Issue, Send and Accept on behalf wait until a saved edit is on the page, not only until it is saved: the question shows the total after the edit. Accept on behalf also waits while a removed line can still be brought back, says why under the buttons, and asks once more when it is confirmed. A read of the quote no longer clears what was typed in its window.
- What gets the focus with the keyboard stays below the pinned header of an invoice and a quote.
- The panel behind "Open Web UI" and "Other port" stays inside the window at 390 px and on a low screen (its content scrolls), and clear of the navigation at 1024 px.
- `DocumentWorkspace`, `NetworkDeviceHeader` and `NetworkDeviceSkeleton` are gone; nothing used them any more.

Requests, the actions offered per state and permission, the words of the questions before an action, the guards for unsaved work, the keys in the address and the anchors are unchanged. They were written down first, as tests that were green on the old pages (first commit).

The shared layout gained small options, each off by default: `pinned` (header and tabs stay in view over a long document), `keepMounted` (a tab whose panel stays mounted, for an editor), and `className` and `title` of the status.

## Linked Issues

Refs #14987, #14905

Four of the ten record pages that were left. Six stay in the baseline.

## Merge Danger

**Door:** two-way (revert the PR; web only, no data, no API)

**Blast radius:** partner billing (the pages of invoices, quotes and contracts) and the page of a network asset

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [x] Refactor (no behavior change, apart from the states and the fixes named above)
- [ ] Documentation
- [ ] CI / build / tooling

## UI coherence statement

- Page type: record (rule 13), four existing pages, no new one. The contract is a variant without tabs (`recordRoots.ts`).
- Shared parts: `RecordPage`, its header, tab strip, states and refresh notice.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 2 tab strips, 4 page headers, 1 loading skeleton.
- New nouns in the copy: none. The network asset is called a network asset.

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the suites below, the rest is left to CI
- [x] Added new tests
- [x] Manual testing (below)

On the last code:

- `pnpm pre-pr`, complete: 61 passed, 0 failed, 0 skipped. It includes ESLint and `astro check` of the web app.
- `npx vitest run` over `components/billing`, `components/shared/record`, `components/devices/networkDevice`, `NetworkDevice*`, `src/locales` and `src/lib/i18n`: 265 files of 265, 3836 tests passed.
- The other web tests that read the source from disk: 152 files of 152, 3492 tests passed, 1 todo. With the run above, 200 of 200 such files ran.
- `npx tsc --noEmit` in `apps/web`: clean.

Before the last round of changes, and not repeated in full after it: all of `components/devices`, `components/shared` (541 files, 9178 tests) and `components/contracts`: passed.

- Docs search in `apps/docs/src/content/docs` for the controls that moved: no text was wrong, nothing changed.
- No API check: nothing under `apps/api` or `packages/` changed.

Seen red first: the layout guard for each of the four pages after its baseline line was taken out; the new cases for gone, no access, not read, the frame and late answers on the old pages (invoice 5, quote 7, contract 5, network asset 4); the 9 cases that the review led to; the 2 cases for the place of the web page panel; 16 cases for the wait after a save and for Accept on behalf; 2 for the focus under the header; 3 for the height of the panel.

Looked at in Chromium with a mocked API. Stepping back with Shift+Tab through the drafts of an invoice and a quote at 390 and 1280 px: no stop is under the header (quote before: 93 and 66 of 120). The web page panel at 740 x 360: inside the window, Connect reachable. At 390, 1024 and 1280 px, before the last round: invoice draft, sent and gone; quote draft and sent; contract draft and active; network asset. Nothing pushes the page sideways and no control of the header is out of view. A long customer name and a wide table in the details of a quote did that before and no longer do.

**Not verified**
- No real API and no real data: the browser check used made-up answers.
- Playwright specs were not run. None of them uses a control that changed its test id or its place.
- The whole web suite is left to CI, as is everything outside `apps/web`.
- Print output was not printed: the preview tabs and their components are unchanged.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms (see "Not verified")
- [x] No secrets, credentials, or personal data included
- [x] UI coherence statement: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCuJMjG9AHGbT4hC6N
````
