# Integrations: readable in the dark theme, and on a tablet

Branch `fix/integrations-in-the-dark`, from `origin/fix/shared-parts-joined-43`. No pull request was opened.

| Point | Result | Note |
|---|---|---|
| LK15 customer import in the dark | fixed now | heading 1.01 to 1, label 2.38 to 1 before; all at least 4.5 to 1 now |
| LK16 marks and notes stay bright | fixed now, for the files of this package | UniFi left: open changes of others. Lines are below |
| LK10 a select as wide as its longest choice | fixed now, `AccountingMappingWorkbench.tsx` only | numbers below |
| LK23 single rows that push the page | fixed now, `matching/SuggestionChip.tsx` only | numbers below |
| LK25 small click areas | fixed now, only the eyes that show a secret | 16 px before; 28 px with a mouse, 44 px on touch |
| ST11 badges and notices stay white | fixed now, for the files of this package | every line of the list in these files is done. Left: `UnifiIntegration.tsx`, `BackupProvidersIntegration.tsx:272`, `EdrProvidersIntegration.tsx:354` (not in this package); lines below |
| ST17 "gefälscht", "usurpé d'identité" | fixed now | German, French (France) and French (Canada); the point names no fault in the other languages |
| ST19 blurred hint in the empty Google key field | fixed now | a typed key is still blurred until the field has the focus or the eye is pressed |
| ST24 Huntress secret fields without a name | fixed now | all four fields |

## Numbers from a browser

Development server, made-up answers of the API (`e2e-tests/narrow-windows/stage.ts` plus own answers for the integrations), Chromium. How far the page is too wide, in px, before and after:

| Page | Language | 360 | 768 | 1024 | 1280 |
|---|---|---|---|---|---|
| QuickBooks items, one account name of 150 letters | English and German, the same | 943 to 0 | 847 to 0 | 783 to 0 | 527 to 0 |
| Pax8, one suggested match | English | 82 to 0 | 0, 0 | 0, 0 | 0, 0 |
| Pax8, one suggested match | German | 147 to 0 | 0, 0 | 0, 0 | 0, 0 |

Eyes (Pax8, Huntress with four fields, SentinelOne, Microsoft 365, Google), English: 16 x 16 before at all widths. Now 44 x 44 at 360, 768 and 1024 (touch) and 28 x 28 at 1280 (mouse). With a mouse the icon is at the same place to the pixel, except Pax8, where it moved down 2 px to the middle of its field. German was not measured for the eyes: the field has no text beside it.

Compact density took the right padding of these fields back to 8 px, so a long secret ran under the eye. That was so before; the larger button would have made it worse, so the padding now holds (40 px, 44 px on touch), measured in compact density on Microsoft 365, Google and SentinelOne.

## Deviations

1. Severity of a Huntress incident uses `SEVERITY_CHIP`, not `CHIP_TONE`: it is the shared scale for that in the same file. "Low" is therefore blue now and was grey; "critical" is red and was rose. An unknown severity stays grey.
2. ST11: I also changed plain coloured words in the same files (results, errors, warnings). They were 3.6 to 3.8 to 1 in the dark theme, and 3.1 to 3.5 to 1 in the light one, so these words are a little darker in the light theme too. The large numbers of Huntress and SentinelOne follow, so that one colour is used on the card. Icons are unchanged.
3. The chip has a fixed corner radius (`rounded-2xl`) in place of `rounded-full`: one line still looks like a pill, several lines look like a box. In a table the chip is now narrower and higher in some windows (768 px: 227 x 102 before, 147 x 130 now).
4. One file outside the list was changed: one line was taken out of `apps/web/src/lib/__tests__/baselines/controls-have-names.txt`. The guard fails while a repaired field is still on its list.
5. The eye of the backup connection card was left: it is 34 x 30 px and stands beside its field.

## Checks

- Vitest, on the final code: 289 of 289 files, 6712 tests passed, 1 todo. That is the whole folder `components/integrations` and all 227 web test files that read from disk. Not run: the web tests of other folders, which these files do not touch.
- `npx astro check` in `apps/web`: 7207 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 79 passed, 1 failed (`golangci-lint`: the header `pcap.h` was missing on the machine). With the package installed, the same lint command gave 0 issues. This branch has no Go file.
- API, contract and integration tests: not run, nothing under `apps/api` changed.
- The narrow-window spec was not run (it needs a build). Its page `/integrations` is the overview, which did not change.
- One reviewer read the difference, one round. Fixed: the padding beside the eye in compact density, and a button of the Huntress search that had got the new size by mistake. Passed on: the second Google text and the backup eye.

## Seen red first

- LK15, LK16, ST11: new `integrationColours.test.ts`, 37 red cases on the old code (9 files with a light box, 28 coloured words below 4.5 to 1).
- ST17: 3 cases (de-DE, fr-FR, fr-CA). ST19: 1 case. ST24: 1 case ("no form control was found associated to that label").
- LK10, LK23, LK25 are layout: the numbers above, no unit test.
- `controls-have-names.test.ts` was red after ST24 until the line of deviation 4 was gone.

The colour test reads each class string by itself. It does not see a text whose colour comes from one element and whose tint from another, nor a colour under the pointer.

## To look at in a browser

Seen by me with made-up answers, dark at 1280 px: QuickBooks (connected), customer import, Huntress (error), SentinelOne, Microsoft 365, Google (not connected), Pax8 (failed sync). Not seen:

1. Dark theme, a backup connection in the states active, needs new credentials, error, syncing and switched off: badges, and the notice with the button "Re-enter credentials".
2. Dark theme, an EDR connection that needs new credentials: the same notice.
3. Dark theme, QuickBooks or Xero that needs a new sign-in and has a last error: badge, error line, Disconnect.
4. Dark theme, customer import where one customer fails: the red box with the list of failures.
5. Dark theme, Huntress: press "Generate" for the webhook secret, look at the notice; save, look at the result beside the buttons.
6. A real tablet: tap the eye of each of the five cards, and the field directly beside it.
7. Google: type a key, leave the field: it is blurred. Empty it: the hint is sharp.
8. Phone, German, Pax8 with a suggested match: the chip reaches a few px over the border of its card, inside the page (see the next section).

## Decisions for the owner

1. "Low" severity blue or grey? Recommendation: keep blue, as in the other lists that use the shared scale.
2. `adminImpersonated` (Google card, connection details) has the fault of ST17 in a second key: German "Admin (imitiert)", French "Admin (usurisé d'usurpation)", which is no French. ST17 names only the first key, so I left it. Recommendation: change line 399 of the three files:
   - `de-DE`: `"adminImpersonated": "Admin (in dessen Namen gehandelt wird)",`
   - `fr-FR` and `fr-CA`: `"adminImpersonated": "Admin (au nom duquel Breeze agit)",`
   - Spanish "suplantado" (both keys) can also be read as a stolen identity; a native speaker should look.
3. Four more labels belong to no field: three on the Google card (domain, administrator, key) and the webhook address of Huntress. The same repair as ST24. Recommendation: a small follow-up.

## Lines for files of others

- `Pax8CompanyList.tsx` (card on a phone): the column of the value is about 85 px wide at 360, and the button "Übernehmen" alone is 80. The chip needs the full width of the card there.
- Documentation: nothing to change.
- The dark colours that are left (LK16, ST11). This patch was made by script and read through; it was not type checked or run:

```diff
diff --git a/apps/web/src/components/integrations/BackupProvidersIntegration.tsx b/apps/web/src/components/integrations/BackupProvidersIntegration.tsx
index 7435c56..ef0e02b 100644
--- a/apps/web/src/components/integrations/BackupProvidersIntegration.tsx
+++ b/apps/web/src/components/integrations/BackupProvidersIntegration.tsx
@@ -22,0 +23 @@ import { ReadOnlyNote, useMayChange } from "../settings/PermissionFieldset";
+import { CHIP_TONE } from "../shared/chipTones";
@@ -272 +273 @@ export default function BackupProvidersIntegration() {
-              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
+              <div className={`mt-4 rounded-md border p-4 text-sm ${CHIP_TONE.success}`}>
diff --git a/apps/web/src/components/integrations/EdrProvidersIntegration.tsx b/apps/web/src/components/integrations/EdrProvidersIntegration.tsx
index e0dff0c..3ffe1b5 100644
--- a/apps/web/src/components/integrations/EdrProvidersIntegration.tsx
+++ b/apps/web/src/components/integrations/EdrProvidersIntegration.tsx
@@ -26,0 +27 @@ import { useMayChange } from "../settings/PermissionFieldset";
+import { CHIP_TONE } from "../shared/chipTones";
@@ -185 +186 @@ export default function EdrProvidersIntegration() {
-        <div data-testid="edr-providers-readonly" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
+        <div data-testid="edr-providers-readonly" className={`rounded-md border p-3 text-sm ${CHIP_TONE.warning}`}>
@@ -354 +355 @@ export default function EdrProvidersIntegration() {
-              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
+              <div className={`mt-4 rounded-md border p-4 text-sm ${CHIP_TONE.success}`}>
diff --git a/apps/web/src/components/integrations/UnifiIntegration.tsx b/apps/web/src/components/integrations/UnifiIntegration.tsx
index 41ded57..185dcae 100644
--- a/apps/web/src/components/integrations/UnifiIntegration.tsx
+++ b/apps/web/src/components/integrations/UnifiIntegration.tsx
@@ -15,0 +16 @@ import ApiKeysCard from "./unifi/ApiKeysCard";
+import { CHIP_TONE } from "../shared/chipTones";
@@ -150 +151 @@ function UnifiPanel({ onRetry }: { onRetry: () => void }) {
-            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-700"
+            className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.warning}`}
@@ -158 +159 @@ function UnifiPanel({ onRetry }: { onRetry: () => void }) {
-            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-red-200 bg-red-50 px-3 py-1 text-xs text-red-700"
+            className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.danger}`}
@@ -166 +167 @@ function UnifiPanel({ onRetry }: { onRetry: () => void }) {
-            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs text-emerald-700"
+            className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.success}`}
@@ -174 +175 @@ function UnifiPanel({ onRetry }: { onRetry: () => void }) {
-            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-600"
+            className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}
@@ -184 +185 @@ function UnifiPanel({ onRetry }: { onRetry: () => void }) {
-          className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
+          className={`rounded-md border px-3 py-2 text-sm ${CHIP_TONE.warning}`}
@@ -193 +194 @@ function UnifiPanel({ onRetry }: { onRetry: () => void }) {
-          className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
+          className={`flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${CHIP_TONE.warning}`}
diff --git a/apps/web/src/components/integrations/unifi/ApiKeysCard.tsx b/apps/web/src/components/integrations/unifi/ApiKeysCard.tsx
index 3a8acfd..0678103 100644
--- a/apps/web/src/components/integrations/unifi/ApiKeysCard.tsx
+++ b/apps/web/src/components/integrations/unifi/ApiKeysCard.tsx
@@ -19,0 +20 @@ import { useUnifiKeys } from "./useUnifiKeys";
+import { CHIP_TONE } from "../../shared/chipTones";
@@ -34 +35 @@ function statusClasses(status: UnifiKeyStatus): string {
-      return "border-emerald-200 bg-emerald-50 text-emerald-700";
+      return CHIP_TONE.success;
@@ -36 +37 @@ function statusClasses(status: UnifiKeyStatus): string {
-      return "border-amber-200 bg-amber-50 text-amber-700";
+      return CHIP_TONE.warning;
@@ -38 +39 @@ function statusClasses(status: UnifiKeyStatus): string {
-      return "border-red-200 bg-red-50 text-red-700";
+      return CHIP_TONE.danger;
@@ -40 +41 @@ function statusClasses(status: UnifiKeyStatus): string {
-      return "border-slate-200 bg-slate-50 text-slate-600";
+      return CHIP_TONE.neutral;
@@ -227 +228 @@ export default function ApiKeysCard({
-                          className="ml-1 text-amber-700"
+                          className="ml-1 text-warning-ink"
@@ -320 +321 @@ export default function ApiKeysCard({
-                    className="h-8 rounded-md border border-red-200 px-2.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
+                    className="h-8 rounded-md border border-destructive/40 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
@@ -409 +410 @@ export default function ApiKeysCard({
-              <p className="text-amber-700">
+              <p className="text-warning-ink">
diff --git a/apps/web/src/components/integrations/unifi/ConnectedSummaryCard.tsx b/apps/web/src/components/integrations/unifi/ConnectedSummaryCard.tsx
index 3423a02..57bbbd6 100644
--- a/apps/web/src/components/integrations/unifi/ConnectedSummaryCard.tsx
+++ b/apps/web/src/components/integrations/unifi/ConnectedSummaryCard.tsx
@@ -12,0 +13 @@ import type { UnifiStatus } from "./unifiTypes";
+import { CHIP_TONE } from "../../shared/chipTones";
@@ -47 +48 @@ export default function ConnectedSummaryCard({
-          className="rounded-md border border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-800"
+          className={`rounded-md border px-3 py-3 text-sm ${CHIP_TONE.warning}`}
@@ -55 +56 @@ export default function ConnectedSummaryCard({
-              className="mt-1 text-xs text-amber-700"
+              className="mt-1 text-xs text-warning-ink"
@@ -79 +80 @@ export default function ConnectedSummaryCard({
-          className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
+          className={`rounded-md border px-3 py-2 text-sm ${CHIP_TONE.danger}`}
@@ -136 +137 @@ export default function ConnectedSummaryCard({
-          className="inline-flex h-9 items-center gap-2 rounded-md border border-red-200 px-3 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
+          className="inline-flex h-9 items-center gap-2 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
diff --git a/apps/web/src/components/integrations/unifi/RestrictedKeyNotice.tsx b/apps/web/src/components/integrations/unifi/RestrictedKeyNotice.tsx
index df3f1cb..d2fed1b 100644
--- a/apps/web/src/components/integrations/unifi/RestrictedKeyNotice.tsx
+++ b/apps/web/src/components/integrations/unifi/RestrictedKeyNotice.tsx
@@ -9,0 +10 @@ import "@/lib/i18n";
+import { CHIP_TONE } from "../../shared/chipTones";
@@ -24 +25 @@ export default function RestrictedKeyNotice({
-      className={`flex gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 ${className}`}
+      className={`flex gap-3 rounded-md border p-3 text-sm ${CHIP_TONE.warning} ${className}`}
diff --git a/apps/web/src/components/integrations/unifi/SiteMappingCard.tsx b/apps/web/src/components/integrations/unifi/SiteMappingCard.tsx
index 878fa95..7190e52 100644
--- a/apps/web/src/components/integrations/unifi/SiteMappingCard.tsx
+++ b/apps/web/src/components/integrations/unifi/SiteMappingCard.tsx
@@ -24,0 +25 @@ import type {
+import { CHIP_TONE } from "../../shared/chipTones";
@@ -277 +278 @@ export default function SiteMappingCard(props: SiteMappingCardProps) {
-          className="mb-4 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
+          className={`mb-4 flex items-start gap-2 rounded-md border px-3 py-2 text-sm ${CHIP_TONE.warning}`}
@@ -296 +297 @@ export default function SiteMappingCard(props: SiteMappingCardProps) {
-          className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
+          className={`rounded-md border px-3 py-2 text-sm ${CHIP_TONE.warning}`}
```

## Release note

Integrations are readable in the dark theme: badges, notices, errors and the customer import no longer show as bright patches or invisible text. On a tablet the button that shows a secret is large enough to tap, and a long account name or a suggested match no longer pushes the page sideways. The secret fields of Huntress have names for screen readers, and the hint in the empty Google key field is sharp.

## Pull request text

**Title:** fix(web): integrations are readable in the dark theme and fit a tablet

**Body:**

The cards under Integrations used fixed light colours, so badges and notices stayed bright patches in the dark theme and the heading of the customer import could not be seen.

- Badges, notices and Disconnect buttons use the shared chip tones and the ink tokens. Coloured words clear 4.5:1 in both themes, held by `integrationColours.test.ts`.
- The income account select of the QuickBooks items stays inside the page: 783 px too wide at 1024 before, 0 now.
- A suggested match wraps on a phone: 82 px (English) and 147 px (German) too wide at 360 before, 0 now.
- The button that shows a secret is 28 px with a mouse and 44 px on touch, and the field keeps room for it in every density.
- The secret fields of Huntress have their label as their name.
- The hint of the empty Google key field is not blurred; a typed key still is.
- German and French no longer call the administrator's address forged.

Only classes, sizes and labels: no request and no permission changes. No setting is added.

Refs #14905
