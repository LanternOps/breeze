# Agreements, the service tab and Pax8 after a walk in the browser

Branch: `fix/agreements-and-service-after-the-walk`, from `fix/shared-parts-joined-45` (35f59e180a). Ten commits: one for each point and one for what the review found. No pull request is open.

| Point | Result | What is true now |
|---|---|---|
| WB3, endpoint messages on a phone | fixed now | The list is no wider than the phone. Below `lg` a pressed message comes into view and takes the focus, and "Back to the list" stands above it. |
| WB5, refused Disconnect of Pax8 | fixed now | The box with the reason scrolls into view. It already had `role="alert"`, so the reading out was there already. |
| WB9, switch of the organization on Signed agreements | fixed now | The open view stays (`status`); an open request, the page, the sort and the search do not. |
| WB10, settings of an organization | fixed now | `/settings/organizations/<id>` is `org-record`, so the page no longer asks to choose an organization. |
| WB12, name of an invoice line | fixed now | The item column is at least 11rem wide. |
| WB13, buttons above a contract's deliverables | fixed now | They wrap. |
| WB15, 90 days on the service tab | fixed now; fixed column left | The first 10 dates, then "Show all (n)". The fixed column belongs to the shared list: see "Lines for files of others". |
| WB16, Void names the recipients | fixed now | The first three addresses and "+N more", in the words Remind uses. |
| WB18, addresses in the request lists | fixed now | One line each, cut, with the whole address as title while it is cut. |

## Deviations

1. The session was set up for the branch `claude/agreements-service-pax8-xgi1l0`. The brief names other branches, so I used those; the first one was not created.
2. WB3: "Back to the list" and the jump apply below `lg`, where the message stands under the list. From `lg` on nothing moves.
3. WB15: the choice "Show all" is kept in the address (`upcoming=all`). So it survives another tab and Back, and also a reload or a shared link.
4. WB15: after "Show all" the focus goes to the 11th row, and after "Show less" the button is brought back into view. The brief did not ask for either.
5. WB16: the recipients are also part of the dialog's description, so a screen reader says them when it opens.
6. WB5: the box is scrolled to the middle of the window also when it was already visible (phone and tablet). That is how `scrollWithinNearest` works here.
7. WB18: at 1280 px the recipient column is a little narrower than before (252 instead of 281 px in English).
8. The handoff branch stands on the base branch, not on an empty history: the pre-push hook refuses a branch without a common ancestor, and I did not skip the hook.

## Checks

| Check | Result |
|---|---|
| Web tests: folders `agreements`, `integrations`, `organizations`, `contracts`, `billing`, `endpointMessages`, all of `src/lib` and `src/locales`, and every test that reads source from disk, directly or through a helper | 905 of 905 selected files passed, of 3704 web test files in all. 15939 tests passed, 1 skipped, 1 todo. |
| The other 2799 web test files | not run |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings, 532 hints |
| `pnpm pre-pr` | 80 passed, 1 failed: `golangci-lint`, because the container had no `pcap.h`. I installed `libpcap-dev` there and ran the same lint command again: 0 issues. I did not run the whole of `pre-pr` a second time. My commits change nothing under `agent/`. |
| API tests | not run, no route changed |

The browser runs and all checks are on the last commit of the branch.

### Seen red first

- Before the repairs: 8 test files, 390 tests, 16 failed for the intended reasons (WB3 4, WB5 1, WB9 2, WB10 1, WB12 1, WB13 1, WB15 2, WB16 3, WB18 1). Afterwards all 390 passed.
- Review round: 5 new or changed tests were red first (4 endpoint messages, 1 service tab), then green.
- **Not seen red:** the check that the Void dialog's description holds the recipients. It was written after its code.

### Review

One reviewer read the finished difference: no blocker. Fixed: a message that is left before it has loaded no longer pulls the page; "Back to the list" works when the row is no longer in the list; the page does not jump after "Show less"; the recipients are read out with the Void dialog; and some smaller points. Left: on a touch screen a cut address has no title to hover over. Remind shows every address in full, and Void the first three.

## Measured in a browser

Chromium against two production builds, before and after, with a made-up API (`e2e-tests/narrow-windows`); no real server took part. All ten cases at 360, 768, 1024 and 1280 px, 800 px high, in English and German, light and dark, before and after: 320 runs, none failed. Light and dark gave the same results apart from a few pixels.

My first German runs were partly measured before the page had changed to German, so I repeated the contract, invoice, settings and request cases at all widths, and the 360 px column of endpoint messages, Pax8, Void and the service tab, after waiting for it. The numbers below are from the repeated runs where there is one.

| Page | Before | After |
|---|---|---|
| Endpoint messages, 360 | page 264 px too wide; pressed message starts at 1308 px, outside the window | 0 px; message at 274 px, in view, with focus |
| Endpoint messages, 768 | message starts at 1264 px | at 374 px, in view, with focus |
| Endpoint messages, 1024 and 1280 | message beside the list | the same |
| "Back to the list", 360 and 768 | no button | the row is in view and has the focus |
| Pax8 refused, 1024 en, 1280 en and de | box at 759–914 px, below or cut by the window | at 381–483 px, whole in view |
| Pax8 refused, other cells | already in view | in view |
| Signed agreements, switch of organization | opens the first view | "Awaiting signature" stays, at every width |
| Settings of an organization, "All organizations" | "This page shows one organization at a time — choose one to continue." | the line is gone |
| Invoice line name, 360 / 768 / 1024 / 1280 | en 56 / 67 / 118 / 64 px, de 49 / 53 / 91 / 50 px, always cut | 152 px everywhere, "Support block 1" is whole |
| Contract buttons, 360 | page too wide: en 16 px, de 73 px | 0 |
| Contract buttons, 1024 de | 41 px outside their box | inside |
| Service tab, 48 dates | 48 rows; the list of deliverables starts 2092 px down (360: 3684) | 10 rows; 575 px (360: 963) |
| Void question | names no one | three addresses and "+2 more" ("+2 weitere") |
| Long address in the request list | 3 lines at 360, 5 at 768 and 1024, 2 (en) or 3 (de) at 1280 | 1 line, cut |

Two things to know:

- **Invoice.** The table now needs 729 px (German 751). Its frame is 326 to 718 px wide, so it scrolls sideways inside the frame at every width, also at 1280, where "Total" is still visible and what stands right of it needs a scroll. Before, it fitted from 768 px on. The page itself is not too wide.
- **The fixed column at 1024.** The table of deliverables needs 973 px (German 1038) and its frame has 718. The fixed column with Edit and the menu is 109 px wide (German 156). "Last delivered", "Status" and "Portal" lie under or beyond it until one scrolls sideways. It is the same at 768 (German also "Next due") and, in German, for "Portal" at 1280. It was the same before.

Found on the way, the same before and after, and not changed:

- Settings of an organization at 360: the page is 21 px too wide (German 57), from the Save button beside the name.
- Service tab at 1280 in German: the strip of tabs is 15 px too wide after one goes to another tab and back.

## To look at in a browser

1. **Endpoint messages on a phone.** 360 px, more than ten messages, one with a long title. Press the first: the message comes into view. Press "Back to the list": the same row is in view.
2. **Endpoint messages, left early.** The same data on a slow connection. Press a message and scroll away at once: the page does not pull you back.
3. **Pax8.** A connected Pax8 with one order that was sent and has no answer yet. Press Disconnect and confirm, in a window 800 px high: the reason is in view. Listen once with a screen reader.
4. **Signed agreements.** Two organizations, each with a request that waits. Open "Awaiting signature", switch the organization: the view stays. Do it again with a request open: it does not stay open.
5. **Settings of an organization.** Choose "All organizations" in the header, then open the settings of one: no line asks to choose.
6. **Invoice.** A draft with two lines and names of 15 characters or more, at 1280 and 360: the name can be read, and the table scrolls in its frame to the line menu.
7. **Contract.** A draft contract with deliverables, at 360 in German: both buttons are inside the page.
8. **Service tab.** An organization with more than ten deliverables due within 90 days: ten rows, "Show all (n)", another tab and Back, then "Show less". With ten or fewer there is no button.
9. **Void.** A request with five recipients, and one with a single recipient.
10. **Addresses.** A request to a long address, at 1024: one line, and the whole address on hover.

## Decisions for the owner

1. **Columns of the deliverables list at 1024.** Three columns start under or beyond the fixed column. I recommend to leave the fixed column, because it keeps Edit within reach, and to hide "Last delivered" and "Portal" by default. They stay available under "Columns". The lines are below. Against it: "Portal" is a switch people set, not only a value.
2. **Invoice table at 1280.** The 11rem make the name readable and cost a sideways scroll. I recommend to keep it for now and to give the whole table less width later, for example by moving "Customer-visible" into the line menu.
3. **Cut addresses on a touch screen.** I recommend to leave it: Remind shows every address.

## Lines for files of others

None of these is tested.

`apps/web/src/components/deliverables/DeliverableTable.tsx`, only if decision 1 is yes:

```diff
-const DEFAULT_COLUMNS = ['name', 'contract', 'cadence', 'nextDue', 'lastDelivered', 'status', 'portal'];
+const DEFAULT_COLUMNS = ['name', 'contract', 'cadence', 'nextDue', 'status'];
```

I have not measured whether the table then fits at 1024. A person who has already changed the columns keeps their own choice.

`apps/web/src/components/settings/OrgSettingsPage.tsx`, the list in the general section (Save button too wide at 360). The single column takes its width from its content; this lets it shrink:

```diff
-              <dl className="mt-6 grid gap-4 text-sm sm:grid-cols-2">
+              <dl className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-4 text-sm sm:grid-cols-2">
```

`apps/docs/src/content/docs/features/contracts.mdx`, "Service deliverables", first item of the list:

```diff
-- the organization's **Service** tab (`Organizations → (organization) → Service`), with an **Upcoming 90 days** panel;
+- the organization's **Service** tab (`Organizations → (organization) → Service`), with an **Upcoming 90 days** panel that shows the first ten dates, and the rest under **Show all**;
```

`apps/docs/src/content/docs/features/agreements.mdx`, the item on Void:

```diff
-- **Void** withdraws the request, with an optional reason. The link stops working immediately, and a signed agreement can't be voided.
+- **Void** first names the recipients (the first three, and how many more), then withdraws the request, with an optional reason. The link stops working immediately, and a signed agreement can't be voided.
```

## Release note

Several pages are easier to use, above all in narrow windows. On a phone, a pressed endpoint message now comes into view, with a button back to the list. If Pax8 cannot be disconnected, the reason is scrolled into view. The service tab of an organization shows the next ten dates, with the rest one press away. Voiding an agreement request names who loses the link. The name of an invoice line has room to be read.

## Pull request text

**fix(web): agreements, the service tab and Pax8 after a walk in the browser**

Refs #14905

Nine small repairs on pages of the web app. Nothing changes in the API or in who may do what.

- **Endpoint messages:** the list is no wider than a phone. Below `lg` a pressed message is brought into view and takes the focus, and "Back to the list" leads back to its row.
- **Pax8:** when Disconnect is refused, the reason is scrolled into view.
- **Signed agreements:** a switch of the organization keeps the open view, not an open request.
- **Settings of an organization:** the page no longer asks to choose an organization when its address already names one.
- **Invoice editor:** the item column is at least 11rem wide, so the name of a line can be read. The table scrolls sideways in its frame where it does not fit, also at 1280 px.
- **Contract:** the buttons above the deliverables wrap.
- **Service tab:** "Upcoming 90 days" shows the first ten dates, and the rest after "Show all (n)". The choice is kept in the address.
- **Void of an agreement request:** the question names the first three recipients and how many more there are.
- **Lists of agreement requests:** an address stays on one line, with the whole address as title while it is cut.

New texts are in all 8 languages.

**Tests:** 905 web test files passed (the changed folders, `lib`, `locales` and every test that reads source), `astro check` has no errors, and the checks of `pnpm pre-pr` pass. Measured in Chromium with a made-up API at 360, 768, 1024 and 1280 px, in English and German, light and dark, before and after.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvAgUnEvGEuCXxhUpk
