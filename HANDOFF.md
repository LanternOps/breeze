# Invoice, quote and report PDFs: long names, page numbers, every alphabet

Branch `fix/pdfs-that-leave-the-house`, from `origin/fix/shared-parts-joined-62`. No pull request is open.

| Point | Result | Notes |
|---|---|---|
| 1. Long names on the invoice | **fixed now** | Customer and sender. Also address lines, e-mail, tax number and a name of 130 letters without a space. The sender's name in the head, on invoice and quote, no longer runs over the line below it. |
| 2. Number and page on sheets 2 and later | **fixed now** | "number · Page 2 of 3", the same footer as the quote. An invoice of one sheet is byte for byte as before. |
| 3. Names outside Western Europe | **fixed now** for invoice, quote and the reports that the API makes (e-mail, portal). **The reports made in the web app need two lines in `reportExport.ts`** (below) | Without these lines a web report prints the text as today, with one warning in the console. |
| 4. Device inventory, generic table | **fixed now** for ids, heads and states. **The customer's name needs its callers** (below) | The renderer takes `organizationName`; no caller passes it yet. |

All four points still stood in the code before the change.

## Deviations

1. **Five commits, not four.** The fifth holds the fixes from the review, so that no pushed commit had to be rewritten.
2. **Step under a name.** The next line starts at the end of the text above it, less half a point, and never higher than today. The brief's "+ 1" would have moved today's documents by a fraction of a point.
3. **The footer is on sheet 1 too** when an invoice has two or more sheets, as on the quote.
4. **"Página X de Y"** for Portuguese (Brazil) is written in `invoicePdf.ts`, because the document labels are not in "Yours". See the lines for others.
5. **The font is a TypeScript module with base64, not `.ttf` files.** The API bundle then carries it with no copy step in an image, and the web build makes a file of its own from it. The licence is in `packages/shared/src/reportPdf/OFL-Arimo.txt`; copyright and licence are also inside both fonts.
6. **The certificate of a signed agreement does not get the font.** It is drawn anew for each download, and `agreementCertificateVersion.ts` asks that it stays byte for byte what it was. See the decisions.
7. **No new translation keys.** The words in report PDFs are English only today, and the new ones follow that.

What the font does not change:

- Greek, Chinese, Japanese, Korean and emoji are as before. Inside a text that also has a Polish, Turkish or Cyrillic letter they are left out (report) or shown as a box (invoice, quote).
- Italic text in the bundled font stands upright; only regular and bold are bundled.
- In the condensed theme a Cyrillic heading is wider than a Latin one, because Barlow Condensed has no Cyrillic.
- Invoices that are already issued keep the PDF that was stored.

## What the font adds

Arimo 1.341, regular and bold, Latin, Latin Extended and Cyrillic. Measured with a production build before and after point 3; the fixes from the review change it by a few bytes.

| Where | Before | After | Added |
|---|---|---|---|
| API `dist/index.cjs` | 55,385,127 B | 55,526,236 B | 141 KB (80 KB gzip) |
| API `dist/worker.cjs` | 40,525,593 B | 40,666,699 B | 141 KB (79 KB gzip) |
| API `dist/scripts/verify-acceptance-hashes.cjs` | 3,178,064 B | 3,314,674 B | 137 KB (77 KB gzip) |
| **API image, sum of these** | | | **about 420 KB, 236 KB gzip**; `apps/api/Dockerfile` also copies `packages`, 142 KB more |
| Web, `reportExport` chunk | 593,903 B | 595,586 B | 1.7 KB |
| Web, own file `fallbackFontData.*.js` | | 135,978 B | 76 KB gzip, **loaded only when a report has such a letter** |
| Portal | | | nothing: the font is not in its build |

- **API:** the renderers, bundled with the API's own build settings and run outside the repository, made all 66 test PDFs, byte for byte equal to those from source. No image was built.
- **Web:** built three times: before, with this branch alone, and with the two lines for `reportExport.ts` (taken out again). In the browser files only `reportExport` refers to the font file, through a dynamic import.
- **Font missing at run time:** tests cover a chunk that cannot be loaded and a damaged font. The PDF is made, the text is as before, and there is one warning.

## What I saw

66 PDFs with the same data before and after: a German, Turkish, Polish and Cyrillic customer, a long name and a name of 130 letters without a space; invoice and quote in both themes, each with 1 and 60 lines; the inventory with 1 and 60 rows; the executive summary. I looked at a selection as pictures and compared all files byte by byte.

- **Before:** long names printed over the address in both columns. Polish and Cyrillic were garbled in the classic theme. In the condensed theme Cyrillic and some Turkish letters were boxes. The inventory had the device id as its widest column, and "windows" and "online" as raw values.
- **After:** every letter is right, baselines line up and nothing overlaps on invoice and quote. Sheet 2 has its footer. The inventory has the customer under the title, and the Turkish and Cyrillic one takes 5 sheets where it took 6.
- **Byte by byte:** point 3 changed only the Turkish, Polish and Cyrillic files (33). All 33 German and long-name files stayed the same. Point 4 changed only the 12 inventories.
- **Still there, not touched:** in a *report*, a partner name of about 85 letters or more runs into "Confidential" in the footer, and one of 130 letters runs over the report's name in the blue band.

## Checks

| What | Result |
|---|---|
| `packages/shared`, all tests | 440 of 440 files, 10,524 tests passed, 1 skipped |
| API, every unit test file that names the changed services, the certificate, report delivery or the portal reports | 71 files of the API's 6,451: 1,885 tests passed, **1 failed, also without this change** |
| API integration, with Postgres and Redis | 12 files of the 24 that name these services: 96 tests passed. Chosen: the invoice PDF, its appendix, issue and line detail, currency and language, certificate version, agreements and reports in the portal, report branding, two evidence reports |
| Web: every test that reads the source from disk (249 files), and the folders `reports`, `aiAgents`, `fleetDesign` | 396 files together: 7,667 tests passed, 1 todo |
| `npx astro check` in `apps/web` | passed, run by `pnpm pre-pr` |
| Type check of shared and API, tests included | passed |
| `pnpm pre-pr` | 79 of 80 passed. **`golangci-lint` failed**: a C header (`pcap.h`) is not installed here. No Go file is changed |

- **The failing API test** is the picture comparison in `quotePdf.classicRegression.test.ts`. It misses its tolerance by the same value, 0.029870554, on the code before this change, so I read it as a difference in installed system fonts. The comparison of drawing commands in the same file passes. Please look at it in CI.
- **Not run:** the other 12 integration files, the rest of the API's unit tests, an image build, and anything in a browser.

## Seen red first

- **Point 1:** 12 of 12 new tests failed, with overlaps of 7.8 to 46.5 pt.
- **Point 2:** 3 of 4 failed, no footer. The fourth says that one sheet has none; it passes before and after.
- **Point 3:** reports 20 of 20 failed because the functions did not exist yet; invoice and quote 11 of 15 failed (no such font in the PDF, unequal line heights, no warning).
- **Point 4:** 7 of 13 failed on ids, heads, states and the customer's name. The other 6 guard what must stay.
- **Review:** 6 tests failed: a tab, a carriage return or a control character in such a text, and the certificate.

## Review

One reviewer read the finished difference.

- **Fixed:** a box at each Windows line end or tab on an invoice; a report line that ended at a tab; two tests that proved too little.
- **Fixed, found while checking the review:** the font reached the certificate of signed agreements (deviation 6).
- **For another file:** the PDF of an authored agreement never gets the font (below).

## To look at in a browser

1. **Invoice, long names.** Customer "Example Holding for Regional Technical Services and Building Maintenance of the Northern Districts" with a full address, tax number and a long address under `example.com`; one line. Download the PDF: nothing overlaps, and there is no footer.
2. **Invoice of 60 lines**, draft and issued: each sheet has number and page; the draft says "Draft".
3. **Invoice and quote** for "Przykładowa Spółka Łódź", "Örnek Işık Şirketi" and "Пример", in both document fonts: download each and open it in the browser's PDF viewer and in one other viewer.
4. **Report, after the lines for `reportExport.ts` are in.** Open the network tab and download the device inventory of a customer with plain names: no `fallbackFontData` request. Then one with a device called "Бухгалтерия": one request, and the name is right.
5. **The same with that request blocked:** the PDF is still saved, with one warning in the console.
6. **Device inventory as PDF, CSV and Excel:** no device id in the PDF; the other two have it.

## Decisions for the owner

1. **Certificates of signed agreements with Polish, Turkish or Cyrillic names.** Their letters stay wrong today. *Recommendation:* a certificate version 3 that calls `useFallbackFont(doc)`, so that new signatures get it and old ones stay as they are. It needs a migration for the column's default and check.
2. **Long partner names in the band and footer of reports.** *Recommendation:* shorten them with an ellipsis, in a change of its own.

## Lines for files of others

**`apps/web/src/components/reports/reportExport.ts`** (needed for point 3 in the web app, and for the name in point 4):

```ts
import { buildReportPdf, loadReportFonts, parseHexColor, partnerReportConventions, type BuildOpts, type ReportBranding } from '@breeze/shared/reportPdf';

// in the options of exportReport
/** The customer the report belongs to, printed under the title of a plain table. */
organizationName?: string | null;

// in place of `const doc = buildReportPdf(...)`
const { organizationName } = opts;
await loadReportFonts(rows, { summary, previous, branding, deviceGroups, organizationName });
const doc = buildReportPdf(rows, { reportType, generatedAt, timezone, summary, previous, branding, deviceGroups, organizationName });
```

The other web callers all go through `exportReport`, so they need nothing for the font.

**`apps/web/src/components/reports/ReportsList.tsx`**, in `handleDownload`, options of `exportReport`:

```ts
organizationName: run.orgName,
```

**`apps/web/src/components/reports/ReportBuilderPage.tsx`**, in `handleExport`, options of `exportReport` (with `useOrgStore` from `../../stores/orgStore`):

```ts
organizationName: useOrgStore.getState().organizations.find((org) => org.id === currentRef.current?.orgId)?.name,
```

**`apps/api/src/services/reportDelivery.ts`**, in the options of `emailReportRun` and in its `buildReportPdf` call:

```ts
organizationName?: string | null;
// ...
organizationName: opts.organizationName,
```

**`apps/api/src/jobs/reportScheduleWorker.ts`**, in `resolveScheduledDeliveryContext` (its other return, for a report of the whole partner, gives `organizationName: null`), and in the `emailReportRun` call:

```ts
.select({ partnerId: organizations.partnerId, name: organizations.name })
// ...
return { timeZone, branding, partnerId: orgRow?.partnerId ?? null, organizationName: orgRow?.name ?? null };
// ...
organizationName: delivery.organizationName,
```

**`apps/api/src/services/portal/reportsSelfService.ts`**, in `renderRunPdf` (add `organizations` to the import from `../../db/schema`):

```ts
const [org] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
// in the options of buildReportPdf
organizationName: org?.name,
```

**`apps/api/src/services/contractDocumentService.ts`**, in `renderAuthoredContractPdf`, right after `new PDFDocument(...)`. It affects only agreements frozen from then on:

```ts
import { useFallbackFont } from './documentThemes';
useFallbackFont(doc);
```

**`packages/shared/src/documents/labels`** (tidier home, not needed): `pdf.pageOf` with "Page {page} of {count}" and "Página {page} de {count}", then drop the words from `invoicePdf.ts`.

These lines were not compiled, except the font ones in `reportExport.ts`, which were built without `organizationName`.

**Documentation:**

- `features/invoices.mdx`, "PDF and Accounting View", after "a long invoice runs over several pages": "An invoice of two or more pages carries its number and the page at the foot of each page."
- `features/quotes.mdx`, after the sentence on **Document fonts**: "Names in Polish, Turkish, Cyrillic and other Latin or Cyrillic alphabets are printed in a bundled font when the chosen font lacks their letters."
- `features/reports.mdx`, "PDF page size, dates and letterhead": "The PDF of a plain table leaves out internal ids. The CSV and Excel files keep them."

## Release note

- Invoice PDFs: long customer and company names, addresses, e-mail addresses and tax numbers no longer print over each other.
- Invoice PDFs of two or more pages show the invoice number and the page at the foot of each page.
- Invoices, quotes and reports print Polish, Turkish, Cyrillic and other Latin and Cyrillic names correctly. Invoices issued earlier keep their stored PDF.
- The device inventory PDF no longer has a column of ids, says operating systems and states in words, and names the customer under the title. CSV and Excel files are unchanged.

(The third line for reports downloaded in Breeze, and the customer's name in the fourth, hold once the lines for others are in.)

## Pull request text

**fix(billing): long names, page numbers and every Latin and Cyrillic alphabet in PDFs**

Refs #14905

Invoice, quote and report PDFs leave the house, and some of them went out with text that could not be read.

- **Invoice, long names.** Each line of the sender and customer blocks now starts below the end of the one above it. Blocks of ordinary length keep their place.
- **Invoice, page numbers.** An invoice of two or more sheets has the footer of the quote: number and "Page X of Y". An invoice of one sheet is unchanged.
- **Letters outside Western Europe.** A small bundled font (Arimo, SIL Open Font License, Latin and Cyrillic letters, regular and bold) writes a text that has a letter the font in use lacks. Other documents keep their bytes. If the font cannot be loaded, the PDF is made as before with one warning. It adds about 420 KB to the API image; the web app loads 76 KB (gzip) only for a report that needs it.
- **Plain report tables.** No id columns, heads and states in words, and the customer under the title when the caller names one. CSV and Excel keep every column.

The certificate of a signed agreement is left as it is, because it must render the same bytes for good.

Tests: new ones for each point, each seen failing first.
