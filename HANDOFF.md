## State

Finished

Walked on `origin/fix/shared-parts-joined-36` (`aca5a18af0`); the stack was already running when `…-38` was named. No product code changed. Repairs marked "tried" were made in the working copy, looked at in the browser and taken back; no test suite was run on them.

## The 17 lists

"Partly": followed, but one part of the step could not be reached. Nothing of it is counted as holding.

| List | Steps | Hold | Partly | Do not hold | Not possible here |
|---|---|---|---|---|---|
| admin-audit-and-scans | 13 | 13 | | | |
| admin-catalog-lists | 9 | 9 | | | |
| admin-pages-say-what-failed | 10 | 9 | | | 1 (step 6) |
| admin-queues-finish | 10 | 10 | | | |
| audit-details-and-activity-errors | 7 | 7 | | | |
| audit-trail-links-and-user-filter | 11 | 11 | | | |
| keys-admin | 7 | 7 | | | |
| keys-frame-and-undo | 14 | 11 | | 1 (step 2) | 2 (steps 12, 13) |
| keys-loose-ends | 11 | 8 | | 2 (steps 2, 10) | 1 (step 1) |
| menu-numbers-open-what-they-count | 12 | 12 | | | |
| shell-says-what-it-counts | 8 | 8 | | | |
| sign-in-pages-true | 13 | 11 | 1 (step 9) | 1 (step 2) | |
| small-admin-and-ai-pages | 12 | 11 | | | 1 (step 4) |
| small-answers-complete | 9 | 7 | | 2 (steps 8, 9) | |
| small-header | 8 | 5 | 1 (step 2) | 1 (step 8) | 1 (step 5) |
| small-leftovers-of-the-reviews | 7 | 7 | | | |
| trust-queue-second-factor-and-words | 11 | 10 | 1 (step 10) | | |
| **Together** | **172** | **156** | **3** | **7** | **6** |

## Findings, worst first

`web` stands for `apps/web/src`. Screenshots stay on the machine; the names are given for the order only.

### 1. Phone: the product tour runs off the screen and its last button cannot be reached (S, tried, works)

- **Where:** first visit, 390 px wide (small-header 8).
- **Happens:** the windows of the steps are cut at the left edge. The last one is cut at the right edge: "Got it" and the X lie outside the screen. Only a tap beside the window ends the tour. The tour also starts at "2 of 4", because the menu of step 1 is closed on a phone.
- **Expected:** the whole window is on the screen.
- **Proof:** `l38-80` to `l38-82`; with the repair `l38-t3900` to `l38-t3902`. At 1280 px it is right.
- **Repair:** `web/components/onboarding/OnboardingTour.tsx`, `case 'bottom'`:
  ```ts
  pos.left = Math.max(152, Math.min(window.innerWidth - 152, rect.left + rect.width / 2));
  ```

### 2. Browser Back opens every list at its top (M, tried, works)

- **Where:** `/devices`, `/audit`, `/organizations` (keys-frame-and-undo 2).
- **Happens:** scroll down, open another page, press Back: the list stands at 0 (1,722 px before). The router keeps the position of the window, but `<main>` is what scrolls.
- **Repair:** `web/lib/mainFocus.ts`, in `focusMainAfterPageChange`. Tried: 900, 900 and 328 px came back, and Forward starts at 0. Not tried: changes of `#` within a page, a reload, Safari.
  ```ts
  const seen = new Map<number, number>();
  let here: number = window.history.state?.index ?? 0;
  const keep = (e: Event) => {
    if ((e.target as Element)?.id === MAIN_ID) seen.set(here, (e.target as HTMLElement).scrollTop);
  };
  const back = () => {
    here = window.history.state?.index ?? 0;
    const top = seen.get(here) ?? 0;
    const until = Date.now() + 3000; // the rows come after the page
    const put = () => {
      const el = document.getElementById(MAIN_ID);
      if (!top || !el || el.scrollTop >= top) return;
      el.scrollTop = top;
      if (Date.now() < until) requestAnimationFrame(put);
    };
    put();
  };
  document.addEventListener('scroll', keep, true);
  document.addEventListener('astro:page-load', back); // and both removed in the cleanup
  ```
  A person who scrolls up within these 3 seconds would be pulled back: stop `put` at the first wheel, touch or key.

### 3. Clock report: "Refresh" drops every tick (S, tried, works)

- **Where:** `/devices/time` (small-answers-complete 8 and 9).
- **Happens:** tick three devices, press Refresh: nothing is ticked any more. The report promises that the ticks stay and that only a device that left the filter loses its tick. That is true only for the re-read after a row menu: there one request with `deviceIds` was seen, and the one moved device lost its tick.
- **Repair:** `web/components/devices/time/FleetTimeSyncReport.tsx:486`: `setReread((n) => n + 1)` in place of `setRefresh(...)`. Tried: three ticks stay over Refresh and a change of page, and with one device moved to another site two stay. Line 587 (Retry after a failed load) can keep `setRefresh`. The list of sites is then no longer read again by the button.

### 4. Sign out says "Your session expired" (S, tried, works)

- **Where:** Sign out from `/devices`; not from `/alerts` or `/`.
- **Happens:** the sign-in page says "Your session expired. Please sign in again to continue." The list asks once more after the sign-out, and the refusal is taken for an expiry.
- **Repair:** `web/stores/auth.ts:2393`, first line of `evictLocalAuthState()`: `sessionExpiryInFlight = true;` (the sign-in resets it).

### 5. Approvals: Enter in the password or code field does nothing (S, tried, works)

- **Where:** `/approvals`, a critical request (keys-loose-ends 2, which says "Send a wrong one by Enter").
- **Happens:** Enter sends nothing; the person has to go on to Approve.
- **Repair:** `web/components/approvals/ApprovalsInbox.tsx:2081`, around `<ApprovalReauthEntry>` (tried), and the same around `<ApprovalMfaCodeField>` at 2073 (not tried):
  ```tsx
  <div onKeyDown={(event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !approveDisabled) void decide(approval, 'approve');
  }}>
  ```
- **Beside it:** a person without an approver device is asked for the password first and then told to register a device (`l47-e`). Say it before.

### 6. Tab strip: "More" runs off the page, now and then (S, tried, works)

- **Where:** `/tickets` at 360 px: the page moves 20 px sideways in 4 of 8 loads. `/devices/<id>` in German at 1280 px: 29 px, seen once and not again in 4 loads.
- **Happens:** the strip measures again only when an id or a `count` changes. Tickets writes its number into the label ("All open 15"), and a language replaces the label.
- **Repair:** `web/components/shared/OverflowTabs.tsx`, `primaryKey`: `` `${t.id}:${t.label}:${t.count ?? 0}` ``. Tried: 0 of 8 loads move on `/tickets`. The German case was not tried.

### 7. Ages are English in every language (M)

- **Where:** bell, approvals and others ("2m ago", "Just now").
- **Repair:** `formatRelativeTime` in `web/lib/utils.ts:98-112`, used in 43 component files. Return `Intl.RelativeTimeFormat` of the page's language, as the device list does ("vor 17 Minuten"). Not tried; tests that read "2m ago" will change.

### 8. Trust queue: the reason becomes a code after a reload (S/M)

- **Where:** `/admin/trust-queue`, column Reason.
- **Happens:** after Restrict or Restore the typed reason stands there until the next load, then `admin:restrict` or `admin:fraud_flag_restore`, in every language.
- **Repair:** names for these codes in `web/components/admin/serverCodeLabels.ts:28`, or the typed reason from `apps/api/src/routes/admin/trust.ts:143-149`. `TrustQueue.tsx:184` shows it.

### 9. Draft quote: "This can't be undone", and then Undo (S)

- **Where:** remove a line of a draft quote. Undo works.
- **Repair:** `web/locales/*/billing.json`, `removeLineMessage` (English: line 1154): drop the second sentence.

### 10. "4 failed" opens a list that is out of view (S/M)

- **Where:** `/security/scans`, Sweeps, "4 failed" (admin-audit-and-scans 6).
- **Happens:** the right scans open, but 1,022 px down, below "Start a Scan". At a height of 800 px a person sees only the form (`l01-6b`).
- **Repair:** `web/components/security/SecurityScanManager.tsx:393`: put `<FleetScans>` above the form while `failedOf` is set, or scroll to it.

### 11. Phone: a message lies over the open row menu and over "Sign out" (S/M)

- **Happens:** for the 20 seconds of an Undo it covers entries of a row menu and of the account menu.
- **Repair:** the messages are `z-70` (`web/components/shared/Toast.tsx:391`), the menus `z-50` (`ActionMenu.tsx:269`, `layout/Header.tsx:616`). Menus at `z-75`; dialogs stay under the messages. Not tried.

### 12. `/reset-password` does not name the rule when the field is left (S)

- **Where:** sign-in-pages-true 2. The sign-up page does it. The rest of the step holds.
- **Repair:** `web/components/auth/ResetPasswordForm.tsx:47`: `mode: 'onBlur'` in `useForm`, as in `PartnerRegisterForm.tsx:73`. Not tried.
- **Beside it:** on the sign-up page the red rule stays while all four ticks are there, until the field is left. `reValidateMode` or `trigger('password')` on change.

### 13. Manual asset, link by keyboard: the focus is lost at the end (S)

- **Where:** keys-loose-ends 10. The button keeps the focus while it saves; then the window closes and the focus is on nothing.
- **Repair:** `web/components/devices/ManualAssetModal.tsx:266` and `299`: give the focus to the row, or to the list, after `onClose()`. Not tried.

### 14. Columns outside the view at 1280 px (S each, M together)

| Page | What is cut | File |
|---|---|---|
| `/security/admin-audit`, Administrators | Issues outside the panel with all organizations | `security/AdminAccountsDrawer.tsx:96` |
| `/audit` | Details with "View details", and IP | `audit/AuditLogViewer.tsx:624` |
| `/admin/trust-queue` | Devices under the fixed buttons; the evidence at the right edge | `admin/TrustQueueList.tsx` |
| `/devices` | Attention; in German also Status | `devices/list/DeviceListView.tsx` |
| Monitor, Activity, all organizations | OS, Organization, Site | `monitoring/MonitorDevicesList.tsx` |
| `/devices/time` | last column under the fixed buttons | `devices/time/TimeDeviceList.tsx` |

The tables scroll sideways, so nothing is out of reach. Repair: fewer columns by default, or narrower ones.

### 15. Text that breaks or is cut although there is room (S)

- `/settings/users`: mail addresses break inside words, in German after every 4 or 5 letters (`sv-de-_settings_users`). `web/components/settings/UserList.tsx:243`: `block min-w-48 break-words` for `break-all`.
- `/admin/sending-domains`: `mail005.example.co` / `m`. `web/components/admin/SendingDomainsAdmin.tsx:132`: the same.
- `/devices` on a phone: "Acme Exam…" on a card with an empty row beside it. `web/components/devices/list/deviceColumnCells.tsx:194`: `max-w-[min(20rem,25vw)]` only from `md:` on.
- AI for Office at 360 px: the tab "Office add-in usage" stands in four lines. `web/components/clientAi/AiForOfficePage.tsx:143`: add `whitespace-nowrap`.
- A message with an action: the text has a third of the width (`l19-7d`, `l48-d`). `web/components/shared/Toast.tsx:222`: put the action under the text when the text is long.
- AI governance, Denials at 1024 px: the name of a tool stands one word per line.
- `/admin/ai-models` is tight at 360 px. The reason of a failed scan has a very narrow column at 1024 px.

### 16. The MFA line is cut (S)

- On a draft quote and a draft invoice the fixed head of the page covers its lower edge (`web/components/shared/record/RecordPage.tsx:198`, `-top-4 -mt-4`).
- On `/ai/chat` an open tool at the right lies over it, and with it over its close button; only the chat makes room (`l50-b1280`).

### 17. Wrong or missing words (S)

- Custom scan, example of a folder: `C:\\Data\\` with doubled backslashes, in every language. `web/locales/*/security.json`, `cData` (English: line 817).
- German, AI governance: "Filterwerkzeuge..." means tools for filtering. `de-DE/security.json:202`: "Werkzeuge filtern…".
- French, scans: "Historique des numérisations" is about scanning paper (`fr-FR` and `fr-CA/security.json:845`): "Historique des analyses". Line 854, "sur certains appareils", says "on some devices": "sur les appareils sélectionnés".
- German, device event log: "20 logs" is English.
- German, reset and invite pages: "Zurück zur Anmeldung" and "Zurück zum Anmelden" (`de-DE/auth.json:66` and `:310`).
- "No Pending requests", "No Completed requests": a capital in the middle (`/admin/account-deletion-requests`).
- Trust queue, evidence: "ASN Not available / not recorded" says it twice.

### 18. A person without the right sees different things on each administration page (S/M)

- The trust queue and the sending domains show only "Sign in as a platform admin", without a title, to somebody who is signed in. Others have a title and say what is missing.
- **Repair:** one shared view. `web/components/admin/SendingDomainsAdmin.tsx:343`, `TrustQueue.tsx`, `admin.json:889` and `:1097`.

### 19. Small ones (S)

- LLM provider catalog, Add revision: once filled, the four prices have no visible name (`admin/LlmProviderCatalog.tsx:952`).
- `/fleet`: two headings and two Refresh buttons for the same list.
- Dark theme: unticked boxes are white on several pages (devices, groups, tickets, clock report).
- Names differ between menu and title on some pages.
- `/admin/system` keeps its tab in `?tab=`, not after `#` as the other pages do.
- Search window, "Recently visited": a second "Alerts" that shows its raw address (`/alerts?orgId=…`).
- `/devices`: "Wake" is red although it harms nothing. In German the long import button pushes the title into two lines.
- Backup profile: two buttons are both named "Add".
- Site overview: one tile without a number.

## Packages, no file in two of them

| Package | Findings | Files |
|---|---|---|
| A. Frame | 1, 2, 4, 6, 11, 16, 15 (message) | `OnboardingTour`, `mainFocus`, `auth.ts`, `OverflowTabs`, `ActionMenu`, `Header`, `Toast`, `RecordPage` |
| B. Ages in the page's language | 7 | `lib/utils.ts`, `locales/*/common.json` |
| C. Device and monitor lists | 3, 13, 14 (devices, monitor, clock), 15 (card), 19 (Wake) | `components/devices/**`, `components/monitoring/**`, `locales/*/devices.json` (with "20 logs") |
| D. Administration | 8, 14 (trust queue), 15 (domains), 18, 19 (catalog, system) | `components/admin/**`, `routes/admin/trust.ts`, `locales/*/admin.json` |
| E. Approvals and passwords | 5, 12 | `components/approvals/**`, `components/auth/**`, `locales/*/auth.json` |
| F. Security, audit, users, AI | 10, 14 (admin audit, audit), 15 (users, Office, governance), 17 (scans, governance) | `components/security/**`, `components/audit/**`, `UserList`, `components/clientAi/**`, `locales/*/security.json` |
| G. Quote wording | 9 | `locales/*/billing.json` |

First: A, and 3 and 5 out of C and E. They are small and were tried.

## Single steps

"Made up" means that the browser got a made-up answer in place of the server's.

**admin-audit-and-scans:** 1, 3, 4, 5, 7, 8, 9 hold. 2 holds (finding 14). 6 holds (finding 10). 10 holds: no sideways movement at 390, 1024, 1280. 11 holds in German and French (finding 17). Two added steps: Back and Forward with 2.5 s delay never show former rows under the other heading; a late answer to a started scan leaves the other view as it is.

**admin-catalog-lists:** 1 to 6 and 9 hold. 7 holds (made up: a preview with three convertible rows, and the result). 8 holds in German and French, question and list.

**admin-pages-say-what-failed:** 1, 2, 3, 7, 8, 10 hold. 4, 5, 9 hold (made up); the message of 5 is readable in dark. 6 needs a person of a sign-in provider: not possible here.

**admin-queues-finish:** 1 to 8 and 10 hold. 9 holds (made up: Wisp does not run on this stack).

**audit-details-and-activity-errors:** 1 to 7 hold.

**audit-trail-links-and-user-filter:** 1 to 11 hold.

**keys-admin:** 1 to 7 hold.

**keys-frame-and-undo:** 1, 3 to 9, 11, 14 hold. 2: the focus is right, Back is not (finding 2). 10 holds on an emulated touch screen: the request went 18 s after the tap elsewhere, and Undo brought the device back. 12 needs Safari. 13 needs a real screen reader; the window carries title and message as name and description.

**keys-loose-ends:** 1 needs Pax8. 2: the focus stays, Enter does nothing (finding 5). 3, 4, 6, 7, 9, 11 hold. 5 holds (made up). 8 holds with and without the permission. 10: finding 13.

**menu-numbers-open-what-they-count:** 1 to 12 hold.

**shell-says-what-it-counts:** 1 to 8 hold (1, 2, 8 with a blocked request).

**sign-in-pages-true:** 1, 4, 5, 7, 8, 11, 13 hold. 3, 6, 10, 12 hold (made up or blocked). 2: finding 12. 9 holds for a partner administrator; the name in plain text for a member with chosen organizations was not reached, because the server refuses that person the page.

**small-admin-and-ai-pages:** 1, 2, 6 to 12 hold. 3 holds, the kept ticket reply with a made-up request for help. 4 needs a hosted Wisp. 5 holds (made up).

**small-answers-complete:** 1 holds: assign, status, delete, each "3". 2, 6, 7 hold. 3 holds: 140 devices, named and tickable; one request for sites is seen, but it comes from the shared device list and not from the monitor. 4, 5 hold (made up). 8, 9: finding 3.

**small-header:** 1, 4, 6, 7 hold on an emulated phone. 2 partly: an on-screen keyboard does not exist here. 3 holds (made-up request for help). 5 needs VoiceOver or TalkBack; the label reads "Timer running, 0 minutes". 8: it points to the account button, but finding 1.

**small-leftovers-of-the-reviews:** 1 to 4 and 6 hold. 5 holds (made-up counts). 7 holds on all three pages (the invite was made up).

**trust-queue-second-factor-and-words:** 1 to 9 and 11 hold (1 to 6 with a made-up refusal). 10: verified, pending, failed and "suspended by an administrator" have words; "suspended by the platform" was not shown.

## What was not reached

- Real devices, mail, Stripe, Pax8, Microsoft, Google and a model key. AI for Office answers "not enabled" on this stack, so its tables were seen only with made-up answers.
- The Help panel is empty: its site cannot be reached from here.
- Every page named in the lists was opened once in dark at 360 px and once in German at 1280 px, as far as it opens on this stack; only the first screen of each was looked at. French and Turkish only where a list asks.
- No test suite was run.

## The stack, where the documents did not fit

- `.env.example` has `FORCE_HTTPS=true`. With it the API refuses every request on `wt-stack`, which speaks HTTP. Set it to `false`.
- The secrets and the image references in `.env` have to be filled in by hand before `pnpm wt-stack up`.
- Wisp cannot be switched on: `wt-stack` writes `IS_HOSTED=false` into `.env.stack`.
- Behind a proxy with its own certificate the images have to be built before with that certificate.
- Seed by SQL: one transaction for each partner, and each begins with the system scope.
- The language of an account reaches the titles and the path of a page through the cookie `breeze.locale`. A script that changes only the account and the local storage sees English there; that is no fault of the product.
