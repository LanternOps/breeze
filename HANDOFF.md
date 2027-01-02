| Point | State | What / why |
|---|---|---|
| LK11 Capacity twice as wide as a tablet | fixed now | `grid-cols-1` on the grid of the tab. Width of the page content at 768: 1325 (German 1357) in 704 → fits. A very long computer name still widens the phone cards: line for `StorageRunway.tsx` below |
| LK10 a select as wide as its longest choice (SQL Server) | fixed now | `max-w-full` on the select and the row around it, in both places: the empty page (at 360: 553) and the toolbar of a page with instances (660), which the point did not name |
| LK22 overviews as wide as their content (Hyper-V, recovery) | fixed now | The Hyper-V toolbar and the two button rows of the token details wrap. Hyper-V at 360: 867 (German 908); at 1024: 875 (916) in 768. Recovery at 360: 414 (437). All fit now |
| LK19 warning colour as the colour of words (gauge) | fixed now | The figure uses `text-warning-ink` / `text-success-ink`. The arc keeps its colour |
| LK20 dimmed rows with buttons (recovery keys) | fixed now | No dimming. The badge "Replaced" uses `CHIP_TONE.neutral`, because it is now what tells the row apart |
| LK23 single rows that push the page (own files) | fixed now | See the table of widths. What is left in German on two of these pages, and on sign-in with a very long provider name, comes from files of others: lines below |
| LK24 light badges in dark mode (three admin pages) | fixed now | `CHIP_TONE` at every named line, and on the "active revision" and "not verified" badges beside them |
| RN10 + RE8 "Applies to" lies on itself | fixed now | Neither tried repair was enough alone: a long target still reached under the device count at 768. Now `basis-full sm:basis-64`, and a target stays inside its box and wraps |
| RN17 "Export 200 selected" is cut | fixed now | `flex-wrap` and `min-h-10`. Seen cut at 360 in German, and at 360–1280 in German with the note about the limit. Not cut at 390 in English here, where the button just fits |
| SB17 labels of "Admin Account Audit" run into each other | fixed now | The two labels may break, with a hyphen where the browser knows the language. German at 1280: the first label ended at 1115, the second starts at 1107 → ends at 1090 |
| WA19 the prices of a catalog revision lose their name once filled | fixed now | A label that stays above each of the four prices, and above the model id of the provider, which lost its name in the same way. The words were there in all 8 languages |
| Strip of a policy that is not applied | fixed now | `text-warning-ink`: measured 2.04 → 5.80 in light and 7.59 → 8.35 in dark mode. A person who may only read now sees just "Not applied to any device." (one new text, in all 8 languages) |

Branch: `fix/overviews-on-a-phone`, from `origin/fix/shared-parts-joined-43`.

## Widths, before → after

The running web application with made-up API answers and long names, at 360, 390, 768, 1024 and 1280 px, in English and German (Turkish too for sign-in and approvals). Numbers are the width of the content in the width that is there. Every width that is not listed fitted before and still fits.

| Page | Window | Before, English / German | After |
|---|---|---|---|
| Analytics, Capacity | 768 | 1325 / 1357 in 704 | fits |
| Analytics, Capacity | 360 | 575 / 575 | 533 with a computer name of 51 letters; fits with the line for `StorageRunway.tsx` |
| SQL Server, no instance | 360; 768 | 553 / 553; 725 / 725 in 704 | fits |
| SQL Server, with an instance | 360; 390 | 660 / 660; 660 / 660 | fits |
| Hyper-V | 360; 768; 1024 | 867 / 908; 875 / 916 in 704; 875 / 916 in 768 | fits |
| Recovery, token open | 360; 390 | 414 / 437; 414 / 437 | fits |
| New report, series | 360 | 508 / 508 | English fits, German 401 (recipients, line below) |
| Admin, System, Connections | 360; 390 | 400 / 505; 400 / 505 | fits |
| AI Governance, approvals | 360 | 367 / 466, Turkish 438 | English and Turkish fit, German 374 (head of the page, line below) |
| Sign-in, sign-in button with a name of 54 letters | 360; 768 | form 431 wide, 119 and 82 px outside | the form is as wide as the window; the name alone sticks out (line below) |

With the lines below put in for a moment, all of these pages fit at all five widths in all languages tried. They were taken out again.

## Deviations

- **SB17 changes `security/SecurityDashboard.tsx`**, which the brief gave to someone else. The later task named the file and asked for a commit, so only the classes of those two labels changed. Expect a small merge beside other work in that file.
- The job rows above the list in `ConnectionHealthJobsCard.tsx` lay over each other in German at 360. They wrap on a phone now; from 640 px they are as before.
- A target in the "Applies to" strip has `rounded-2xl` instead of `rounded-full`: the same look on one line, and no badge cut at the corner on two.
- In the list of customers of a report series a long name breaks (`SeriesTargetingFields.tsx`).
- RN10 and RE8 are one commit. Three points have a second small commit, from the review.

- WA19 corrected a field without a name, so `src/lib/__tests__/baselines/controls-have-names.txt` had to go from 4 to 3 for that file. The test asks for it.

## Checks

- **Web tests:** 794 of 794 files ran in ten parts (every test of the folders that changed, and every web test that reads the source from disk). 792 passed at once.
  - `controls-have-names.test.ts` failed because of WA19 and is right since its list was shortened.
  - `ScriptEditPage.saved.test.tsx` failed once and then passed five times out of five, four of them alone. Its file is not touched here, so it looks like timing under load; the cause was not looked for.
- After the last code change, 355 of 355 files passed (7549 tests): the source readers, the language tests and the configuration policies. The admin folder ran again after WA19: 37 of 37 files, with the two named above.
- `npx astro check`: 0 errors, 0 warnings.
- `pnpm pre-pr`: 79 of 80 passed. `golangci-lint` could not run to the end: the machine has no `pcap.h`. Nothing under `agent/` changed.
- **Narrow-window spec** on the built application: 133 of 137 passed. The other four fail because a page is narrower than its entry in `knownTooWide.ts`, which other people change too: lines below. It stays red until they are in.
- No API tests: nothing under `apps/api` changed.

**Seen red, for the right reason:** gauge, good 3.67 and warning 2.21 instead of 4.5; the replaced key, `opacity-70` on its row; kill switch, AI models and the LLM catalog (three tests), no tone of the theme on the badge; the catalog form, no visible name at a filled field; the strip, 2.04 instead of 4.5, and the sentence that asks a reader to choose. The layout points have no unit test; the widths above stand for them.

**Review:** one reviewer read the difference. Put right: the second SQL Server select, the strip between 640 and 768 px, and the badge tests, which did not notice a missing border. Left: see the decisions.

## To look at in a browser

1. Analytics, tab Capacity, 768 px. Data: some disks that will be full soon.
2. Backup, SQL Server, 360 px, once without and once with an instance. Data: two protected Windows computers, one with a long name.
3. Backup, Hyper-V, 360 and 1024 px, German. Data: two hosts and one machine.
4. Backup, recovery, 360 px. Data: a token just created, so that the command buttons are there, and a finished bundle.
5. Security, a device with a replaced recovery key, light and dark: the row and "Reveal" look usable.
6. New report, type that allows a copy for each customer, 360 px, German. Data: several customers, one with a long name.
7. Admin, System, Connections, 360 px, German. Data: a source that fails.
8. AI Governance, approvals, 360 px, German and Turkish.
9. Sign-in, 360 px, German and Turkish, with the contact addresses for abuse and security set, so that the footer is there.
10. LLM catalog, kill switch and AI models, dark. Data: one listed and one delisted provider, a verified model, a new model, the switch on and off.
11. A configuration policy, 360, 640, 768 and 1280 px. Data: three targets with filters for role and system.
12. Scripts, Export, 360 and 390 px, German. Data: 200 scripts, all ticked; then more than 200.
13. LLM catalog, Add revision, 360 and 1280 px, German: fill the prices, each keeps its name.
14. An active policy that applies to nothing, light mode, once as a person who may edit and once as one who may only read.
15. Security overview, 1280 px, German and English: "Admin Account Audit". Whether the long word gets a hyphen depends on the browser.

## Decisions for the owner

1. The panel "Platform admin needed" in `LlmProviderCatalog.tsx` and `AiKillSwitch.tsx` is still light blue in dark mode. No point named it. **Recommended:** the look of the same panel in `AiModels.tsx` (`bg-card text-muted-foreground`).
2. The footer of the script import has the same build as the export had. Not seen cut. **Recommended:** the same `flex-wrap` and `min-h-10`.

## Lines for files of others

- `W/analytics/StorageRunway.tsx`, phone card: `<span className="font-medium">{renderDevice(row)}</span>` → `<span className="min-w-0 font-medium">{renderDevice(row)}</span>`. Tried.
- `W/reports/series/SeriesRecipientsSection.tsx:100`: `className="space-y-4 rounded-md border p-4"` → `className="min-w-0 space-y-4 rounded-md border p-4"`. Tried.
- `W/ai-risk/AiRiskDashboard.tsx:435`: `flex items-center gap-2` → `flex flex-wrap items-center gap-2`. Tried.
- `W/auth/LoginPage.tsx:540`: put the words of the button into `<span className="min-w-0 wrap-break-word">…</span>`. Tried.
- `e2e-tests/narrow-windows/knownTooWide.ts`, at 360, from this branch: the configuration policy `292` → `108`; `'/login': { px: 119, headCut: true }` → `{ px: 43, headCut: true }`. With the line for `LoginPage.tsx` the sign-in page fits, and its entry goes.
- The same file, not from this branch (no file of that page is changed here): `/organizations/${ID.org}#overview` fits now, so its entries go, `58` at 360 and `63` at 1280.
- Documentation: nothing to change.

## Release note

Analytics, backup, report series, AI approvals, configuration policies, the script export and sign-in fit a phone or tablet without pushing the page sideways. Replaced recovery keys are no longer greyed out, and badges on the AI admin pages follow the dark theme. The price fields of an LLM catalog revision keep their names.

## Pull request text

fix(web): overviews, reports and sign-in fit a phone

Several pages were wider than a phone or tablet, so buttons and figures were cut or lay over each other. They now wrap or stay inside the window:

- Analytics (Capacity), SQL Server and Hyper-V backup, recovery tokens
- Report series, AI approvals, admin connection jobs, sign-in
- "Applies to" on a configuration policy, the script export, the admin account audit on the security overview

Also:

- The figure of an analytics gauge is readable in light mode.
- A replaced recovery key is no longer dimmed: its "Reveal" button always worked, and a disk may still need that key.
- Badges on the LLM catalog, kill switch and AI models pages use the tones of the theme in dark mode.

- The price fields of a catalog revision keep their names once they are filled.
- The warning on a policy that is not applied is readable, and a person who may only read is no longer asked to choose where it applies.

No API or data changes. One new text, in all 8 languages. The layouts were measured in a browser at 360, 390, 768, 1024 and 1280 px in English and German. The colours have unit tests.

Refs #14905
