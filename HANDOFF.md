# Handoff: the organization record on a phone

Branch `fix/small-windows-organization-record`, made from `origin/fix/shared-parts-joined-31`. No pull request is open.

| Point | Result |
|---|---|
| 10 a. Service: names without width, page too wide | **Fixed now** in `OrgServiceTab.tsx`. The name has 294 px at 360 (before: 0) and can break; the contract is under it. With a 50-letter word in a name, the page is still 429 wide (before: 725) because of one button in `deliverables/DeliverableTable.tsx`, which is not in "Yours". Its line is below; with it the page is 360. |
| 10 b. Overview: page too wide | **Fixed now** in `OrgOverviewTab.tsx`: 796 → 360. |
| 10 c. Trust Center: page too wide | **Fixed now** in `TrustDocumentsSection.tsx`: 406 → 360 with short names, 798 → 360 with long ones. |
| All 11 tabs and `/sites/[id]` at 360 px | **Looked at.** Billing, Users and the site's Devices tab are still too wide with long names. They are in files of others; the lines are below. The long mail address in the site's details is fine already (360, nothing changed). |

## What changed

- **Service, "Upcoming 90 days".** Below `sm`: contract and date under the name, name 36 px high for a finger. From `sm`: side by side as before, the contract takes at most half of the row, and a long name or contract goes to a second line.
- **Overview.** `grid-cols-1` on both grids. Alert and activity rows break a long word.
- **Trust Center, documents.** `grid-cols-1` on the grid. The row with the visibility and "Confirm" can wrap: once the column kept to the screen, "Confirm" lay over the arrow buttons. Titles in the error message can break.

## Deviations

- A long name in Service also breaks from `sm` up; it was cut with "…" before, or had no width (0 px at 768 and 1024). With ordinary names, 1280 looks as before.
- The name in Service is 24 px high from `sm` (before: 20). The rows did not grow.
- No new text, so no language file changed.

## Measured

Headless Chromium on the built app, before and after. **Every answer of the API was made up**: names of about 90 characters, names with one word of 50 letters, 6 deliverables, 6 documents, 4 alerts, 20 activity rows, a mail address of about 100 characters. Answers that the harness did not know were an empty list. "200 %" is 1280 px with 200 % zoom, emulated as 640 px at double density. Names are long unless the row says otherwise.

Width of the page, in px:

| View | Overview | Service | Trust Center |
|---|---|---|---|
| 360 | 796 → 360 | 725 → 429 (360 with the line for `DeliverableTable`) | 798 → 360 |
| 360, short names | 360 → 360 | 360 → 360 | 406 → 360 |
| 360, dark | 796 → 360 | 725 → 429 | 798 → 360 |
| 360, German | 796 → 360 | 722 → 429 | 807 → 360 |
| 768 | 868 → 768 | 797 → 768 | 768 → 768 |
| 1024 | 1024 → 1024 | 1024 → 1024 | 1024 → 1024 |
| 1280, light and dark | 1280 → 1280 | 1280 → 1280 | 1280 → 1280 |
| 200 % | 796 → 640 | 725 → 640 | 798 → 640 |
| 1280, German | 1295 → 1295 | 1295 → 1295 | 1290 → 1290 |

German at 1280 is too wide because of the tab strip, also with ordinary names and also before this change (see "Lines for files of others").

Smallest width of a name in "Upcoming 90 days":

| View | Long names | Short names |
|---|---|---|
| 360 | 0 → 294 | 44 → 294 |
| 768 | 0 → 299 | 81 → 81 |
| 1024 | 0 → 331 | 81 → 81 |
| 1280 | 250 → 450 | 81 → 81 |
| 200 % | 0 → 275 | 81 → 81 |

Height of the area, in px:

| Area | 360, short | 360, long | 1280, short | 1280, long |
|---|---|---|---|---|
| Service, "Upcoming 90 days" | 288 → 480 | 288 → 784 | 288 → 288 | 288 → 364 |
| Overview, whole tab | 2203 → 2203 | 2143 → 2453 | 1096 → 1096 | 1213 → 1213 |
| Trust Center, documents | 708 → 754 | 708 → 754 | 416 → 416 | 416 → 416 |

The first screen of Service at 1280 with ordinary names differs in one pixel before and after. No colour changed, so contrast was not measured.

## Checks

All on the last commit, except `astro check`, which ran on the same code.

| Check | Result |
|---|---|
| Web tests: both changed folders and every web test that reads source from disk | 255 of 255 files passed (5839 tests, 1 todo) |
| `npx astro check` | 7052 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no route or service changed |

**Seen red before the fix:** four new tests. Service: the row was not a column below `sm`. Overview: two grids without a column of their own. Trust Center: the same for its grid, and the "Confirm" row could not wrap.

**Review:** one reviewer read the first commit. Two of five findings were fixed (titles in the Trust Center error; the Service test now checks that the contract keeps to its half). One is the `DeliverableTable` line below. One is free text in files of others, also below. One was left: no test covers the breaking of a long word in the Overview rows, because jsdom has no layout and a test would only repeat the class.

## To look at in a browser

1. Service at 360 px, with a deliverable due within 90 days under a contract with a long name: the name is readable, the contract is under it, a tap on the name opens the drawer.
2. Trust Center at 360 px, with a linked document: change its visibility. "Confirm" appears under the choice and does not lie over the arrows.
3. Overview at 360 px, with an open critical alert that has a very long word in its title: the page does not move sideways.
4. On a real phone: the same three tabs. Only headless Chromium was used here.

## Decisions for the owner

1. **Fix long words in the shared card, or list by list?** Recommendation: in the shared card (first line below). It corrects every list that is drawn as cards on a phone, so it needs a look at a few other lists.
2. **Amber text in `TrustDocumentsSection.tsx`.** The "Superseded" and "Confirm the disclosure" lines use `text-warning`, which `DESIGN.md` does not allow as text (2.3:1). It was there before and is not part of this point, so it was left. Recommendation: change both to `text-warning-ink` with the next work on the Trust Center.

## Lines for files of others

All under `apps/web/src/components/`. Lines 1 to 3 were tried together in a build that was thrown away: Service, Billing and Users go to 360, the site's Devices tab from 375 to 364.

1. `shared/ResponsiveTable.tsx`, `DataCard`: `'rounded-md border bg-card p-4 text-sm'` → `'rounded-md border bg-card p-4 text-sm [overflow-wrap:anywhere]'`. For Billing (469) and Users (456). In the trial the value cell of `CardField` in the same file had the class as well; it inherits it from the card.
2. `deliverables/DeliverableTable.tsx:116`: `break-words text-left font-medium` → `text-left font-medium [overflow-wrap:anywhere]`. For Service (429). Needed beside line 1, because `break-words` on the button wins over what it inherits.
3. `shared/filter/ActiveChips.tsx`: in `CHIP`, `inline-flex items-center` → `inline-flex max-w-full items-center`; and `{presetChip.label}` before the remove button → `<span className="min-w-0 truncate">{presetChip.label}</span>`. For the site's Devices tab. 4 px remain there; what causes them was not found.
4. `shared/OverflowTabs.tsx`: in German at 1280 px the "Mehr" button of the organization record ends 15 px outside the page (10 px on Trust Center). The cause was not looked for, so there is no line.
5. From the review, by reading only, not measured: `organizations/record/OrgKeyDatesCard.tsx:404` (notes) and `trustCenter/TrustDeclarationsSection.tsx:180` (statement) have `whitespace-pre-wrap` without a break rule. Add `[overflow-wrap:anywhere]`.

Documentation: nothing to change.

## Release note

On a phone, the Overview, Service and Trust Center tabs of an organization no longer scroll sideways because of long names. In Service, the list "Upcoming 90 days" shows the full name of each deliverable with its contract below it.

## Pull request text

**fix(web): organization record fits a phone on Overview, Service and Trust Center**

On a phone, a long contract name in Service left the name of the deliverable without any width, and the Overview and Trust Center tabs scrolled sideways.

- **Service:** below `sm` the contract stands under the name in "Upcoming 90 days". The name has the full width and can break. On wider screens the contract takes at most half of the row.
- **Overview:** both grids have a column of their own on a small screen, and long words in alert and activity rows break.
- **Trust Center:** the same for the documents grid. "Confirm" wraps under the visibility choice and no longer lies over the arrow buttons.

Measured at 360 px with long names, using made-up API answers: Overview 796 → 360 px, Trust Center 798 → 360 px, name in Service 0 → 294 px wide. With ordinary names, 1280 px looks as before.

Tests: four new ones, each seen red first.

Refs #14905
