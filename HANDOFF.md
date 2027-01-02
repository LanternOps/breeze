# Quotes, contracts and invoices on a tablet and in the dark theme

Branch `fix/money-pages-touch-and-dark`, from `fix/shared-parts-joined-43` (`234560034a`). Web only: no API, no migration, no setting, and no figure of a quote, contract or invoice changed.

| Point | State | What was done |
|---|---|---|
| LK4 | fixed now | The section menu, "Add section" between two sections and the tick boxes of the lines are always shown with `(hover: none)`. "Add section" also gets a line of its own there: shown for good, its lower half was covered by the section below. |
| LK8 | fixed now for `HourBlockPanel.tsx` | The history of the hour blocks scrolls inside its card. The lines for `ContractDetail.tsx` and `InvoiceDetail.tsx` are below. |
| LK17 | fixed now | The sync card uses `CHIP_TONE` and the ink colours. The banner about money that is not applied follows the theme. In quote lines, "count changed" and the three other warnings beside it are readable. |
| LK19 | fixed now for `contracts/` | All hints in `AllowanceCell`, `HourBlockPanel` and `ContractEditor` use `text-warning-ink`. |
| LK25 | fixed now for quote lines and blocks | A label around the tick box takes the tap. |
| RE26 | fixed now | `count_one` and `count_other` in 8 languages. The link beside it no longer says "them". |
| WB1 | fixed now | A number typed after Tab replaces the old one in the price, the cost and the price of the empty last row. |
| WA9 | was fixed already | All 8 languages say "You can undo it for a few seconds", since `5801974a26`. The questions about a section, with and without lines, say the same, and `locales/namedPlaces.test.ts` holds all five texts to it. Nothing changed. |
| "Seen beside the steps, smaller" | left | None of these is in a file of this package. |

## Deviations

- **LK25, 36 px wide and not 44.** This is the width of `TicketQueueList.tsx:139`. 44 px would take 8 px more from the name of the line, which has 86 px left at 360. The height is 60 px in a line and 44 px in the head of a block.
- **LK25, only with `(hover: none)`.** With a mouse nothing moves and the click area stays 14 px. A laptop with a mouse and a touch screen keeps the small area too.
- **WB1, not the repair from the point.** `requestAnimationFrame(() => el.select())` can select a digit that was typed within that frame, so that the next one replaces it. It would also select everything on a click. The selection is now restored together with the raw value, and only when the field was entered with all of it selected, as Tab does.
- **RE26, the link.** "1 contract bills in … Review them" was wrong again. English, Spanish, both French and Italian now say "Review" and its equivalents, as German, Portuguese and Turkish did already.
- **`countPlus` was not split.** It is only used when there are more contracts than one page holds.

## Measured in a browser

Chromium against the built application with made-up answers, at 360, 768, 1024 and 1280 px, in English and German, with touch and with a mouse. The temporary spec is not on the branch.

| | Before | After |
|---|---|---|
| Opacity of section menu, "Add section", tick boxes (touch, all sizes) | 0 | 1 |
| "Add section" covered by the next section (touch) | 9 px | 0 px |
| Tap area of the tick box of a line (touch) | 14 × 14 | 36 × 60 |
| Tap area of the tick box of a block (touch) | 14 × 14 | 36 × 44 |
| Quote with a mouse, all sizes | – | identical |
| Hour block history at 1024, beyond its card | 149 px (en), 279 px (de) | scrolls inside |
| Invoice link in that history at 1024 | cannot be pressed | can be pressed |
| Contract page too wide at 360 | 180 px (en), 310 px (de) | 34 px (en), 187 px (de) |
| The same with the offered lines for `ContractDetail.tsx` | – | 16 px (en), 73 px (de) |
| Tab, then 150 into a price of 8287.12 | `8287.12150` | `150` |
| Tab, then 90 into a cost of 6287.12 | `6287.1290` | `90` |
| Tab, then 30 into 25 in the empty last row | `2530` | `30` |
| Click into a price | cursor where clicked | the same |

The contract page was not too wide at 768 with this data, before or after. In English, the 16 px that remain at 360 come from the button "Add deliverable" (`contract-deliverables-add`). What remains in German was not traced.

## Checks

All on the last commit, `22f92c053a`:

- **Web tests:** 453 of 453 files, 8546 tests passed, 1 skipped, 1 todo. These are all tests of `components/billing`, `components/contracts`, `lib/i18n` and `locales`, and the 227 web tests that read files from disk.
- **`npx astro check`:** 0 errors, 7208 files.
- **`pnpm pre-pr`:** 79 checks passed, 1 failed: `golangci-lint`, because `pcap.h` was missing on the machine. With `libpcap-dev` installed, the same command run alone reports 0 issues. The whole of `pre-pr` was not run again. No file under `agent/` is changed here.
- **Narrow-window spec of the repository:** 15 of 15 for the addresses with billing, quotes and contracts. Run before WB1, which changes no layout. The other addresses were not run.

The API was not touched, so no API, contract or integration tests were run.

**Seen red first:**
- Contrast: 3.12:1 for the contract hints (light), 1.25:1 for "count changed" (dark). The sync card and the banner failed on their light-only fill.
- The classes for touch and the label around the tick boxes.
- The named scroll area of the history.
- "1 contracts bill" and "1 Verträge werden", the missing `count_one` in 8 languages, and the plural link in 5.
- `1234.00150`, `100.0090` and `2530` after Tab. The test that a click keeps its cursor failed on my own first version.

Tests of classes cannot show a layout; the table above does. One reviewer read the difference up to RE26 and found no functional defect. WB1 and the line of its own for "Add section" came later and were not part of that review.

## To look at in a browser

1. Tablet, draft quote with three sections, one of them a price table with two lines: the section menu and "Add section" show without a tap. Move a section, remove one, put one between two others.
2. The same quote: tick a line with a finger, then all lines of the block. The keyboard of the tablet must not open.
3. The same quote on a real iPad: tap into a price and type. Only Chromium was tried.
4. Draft quote with a mouse: Tab from the quantity into the price and type 150. Then click into the middle of a price and correct one digit.
5. Dark theme, issued invoices with a sync that failed, one with a tax difference, one that is synced and one being sent: the badge and the text are readable.
6. Dark theme, invoice with money that is not applied: the banner above the tabs.
7. Dark theme, quote line billed by a device group whose count has changed since.
8. Contract with an hour block and at least three closed periods, one of them with an invoice, at 1024 px: move the history sideways, with a finger and with the arrow keys, and open the invoice.
9. Contracts list with exactly one contract in another currency, in English and German.

## Decisions for the owner

1. **Colour of "Syncing".** `CHIP_TONE.info` is the blue of the main buttons, while `DESIGN.md` ("The Distinct Info Rule") asks for sky blue for a state that is updating. Recommendation: keep the shared tone here, and settle it once in `chipTones.ts`.

## Lines for files of others

**`contracts/ContractDetail.tsx`** (LK8). Line 335, so that no table widens its column:

```tsx
<div className="grid gap-6 lg:grid-cols-[1fr_320px] [&>*]:min-w-0">
```

Around the table of the lines (`contract-detail-lines`) and the one of the periods (`contract-periods`), each with a name for the screen reader:

```tsx
<div className="overflow-x-auto focus-visible:-outline-offset-2" role="region" aria-label={/* title of the table */} tabIndex={0}>
  <table …>
</div>
```

Line 396 (LK19): `text-amber-600 dark:text-amber-500` becomes `text-warning-ink`.

**`billing/InvoiceDetail.tsx`** (LK8), not tried. The row that holds `invoice-detail-headline-label` and `invoice-detail-balance`, and the two rows of the deposit above it (720 and 726): add `flex-wrap`, so that the amount goes below a long label.

**`shared/chipContrast.test.ts`**: `billing/AccountingSyncCard.tsx` can join `FILES`.

**Documentation:** nothing to change.

## Release note

- On a tablet, a quote shows its section menu, "Add section" and the tick boxes of its lines without a mouse, and the boxes are easier to hit.
- A price or cost typed in a quote after Tab replaces the old one.
- The history of hour blocks on a contract scrolls inside its card, so its invoices can be opened on a small screen.
- The accounting sync state, warnings in quotes and hints on contracts are readable in the light and the dark theme.

## Pull request text

**fix(web): quotes, contracts and invoices by touch and in the dark theme**

Refs #14905

On a tablet, a draft quote had no visible way to move, remove or insert a section, because the controls waited for a mouse. They are always shown now where nothing can hover, and a label around the tick boxes of lines and blocks takes the tap (36 px wide instead of 14). With a mouse the page is unchanged.

- A price, a cost or the price of the empty last row typed after Tab replaces the old value. It was appended before (`100.00150`) and refused. A click still sets its cursor.
- The history of hour blocks scrolls inside its card. At 1024 px it ran under the next card, where its invoice links could not be pressed.
- The accounting sync card, the banner about money that is not applied and the warnings of quote lines follow the dark theme. Hints on contract pages use the readable warning ink.
- The currency banner above the contracts has a sentence for one contract in all 8 languages.

**Tests:** contrast against the real theme tokens, classes for touch, plural forms, and typing after Tab. Layout and typing were measured in Chromium before and after, at 360 to 1280 px in English and German.

**Settings:** none added.
