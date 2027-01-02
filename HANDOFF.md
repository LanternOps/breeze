## State
Finished

# The day of the update: v0.135.0 to `fix/shared-parts-joined-69`

Read only. No product code was changed. Both releases were built and run side by side with made-up API answers in a real browser; the API itself was read, not run.

**In short**
- **The worst thing is a tab that stays open.** After the update, the first click in the menu leaves the old frame (menu, top bar) around a page of the new release. From then on the customer chosen at the top is not the customer the page works for. A new site was sent to the wrong customer with a success message. A reload cures it; nothing tells the person to do it. The same happens at every later update.
- **Code that is loaded on demand disappears with the update.** Backup tabs then show an empty page, "Start chat" replaces the device page by a crash text.
- **Old addresses are in good shape.** 433 addresses were opened in both releases. None is a new 404. Old filters and sort orders are translated. One redirect drops a filter.
- **Stored choices are in good shape.** No lost draft, no failing page.
- **New web with an old API** (only with a pinned API image or a half rollback) shows wrong lists without a word.

How sure: **seen** = done in the browser with both builds. **read** = read on both sides of the code, not run.

Paths: `W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`, `D/` = `apps/docs/src/content/docs/`.

---

## Faults, by cause

### 1. Two releases live in one tab, and each has its own memory (seen, both directions)

**Cause.** The parts of the frame are kept over a page change: `transition:persist` in `L/layouts/DashboardLayout.astro:52-91`. Their ids are the same in both releases, so the old frame stays. The new page loads new files, and with them a second copy of every store. `L/stores/orgStore.ts` holds the chosen customer in such a store and reads the browser's copy only once, at its start. `L/stores/auth.ts` adds that customer to each request (`registerOrgIdProvider`, `orgStore.ts:481`). Nothing compares the release of the page with the release of the frame.

**How to see it**
1. Open `/devices` in v0.135.0. Put the new web in its place. Do not reload.
2. Click "Tickets" in the menu. The page is the new one, the frame is the old one. No reload takes place.
3. Choose another customer at the top. The message says "Switched to B" and the top bar shows B.
4. The ticket list asks again, **for customer A** (`GET /tickets?…&orgId=A`).
5. "Create ticket" has customer A filled in.
6. "Sites", "Add site", a name, Save: `POST /orgs/sites` with `"orgId": A`, and "Site New office created". The top bar still shows B, and the form has no customer field that would show it.

Without the swap the same steps use customer B. With the new release as the starting point and another release after it, steps 1 to 5 give the same result, so each later update has this fault too.

**Not the case:** messages do reach the old frame, because `W/shared/Toast.tsx` keeps its store on `globalThis`. Menu, Back, Ctrl/Cmd+K and the ticket draft also work after the swap.

**Expected, not tried:** the other way round (a page that changes the customer itself leaves the top bar behind).

**Smallest repair (tried, works).** A small outside script in the new layout, next to `theme-bootstrap.js` in `L/layouts/Layout.astro:32`, that carries the release and runs at each page change:

```js
// <script is:inline src="/release-guard.js" data-astro-rerun>, the release written in by the server
if (!window.__breezeRelease && document.readyState === 'loading') window.__breezeRelease = release;
else if (window.__breezeRelease !== release) location.reload();
```

- It already helps for v0.135.0 tabs, since the new page brings it. In the test the tab loaded once more, then ticket list and ticket form used customer B.
- It cannot loop: after a full load the two values are equal.
- It must be an outside file. An inline one is refused by the content policy of the page that was loaded first. The same would happen to any inline script that a later release changes.
- It costs what stands unsent in the chat at the side. The page's own text is left behind by the click anyway. Look at that when building it.
- Sharing only the store over `globalThis`, as the messages do, is smaller but leaves every other store doubled.

### 2. A file that is gone after the update is nobody's business (seen)

**Cause.** The web image holds only the files of its own release, and an old `/_astro/…` name answers 404. Nothing listens for it: there is no `vite:preloadError` and no `astro:hydration-error` handler in `apps/web`. `apps/web/sentry.client.config.ts:33-44` drops these errors as expected, so nobody hears of them either.

| What a person does in an open tab | What happens | Code |
|---|---|---|
| Opens a Backup tab not opened before (tried: Vault; eleven parts are built this way) | The whole page goes empty, tabs included. No message. | `W/backup/BackupDashboard.tsx:47-57`, no error boundary |
| "Start chat" on a device | The whole device page is replaced by "This section crashed" and the raw `Failed to fetch dynamically imported module: …` | `W/devices/startChat/useStartChat.tsx:7`, `W/shared/IslandErrorBoundary.tsx` |
| "Try again" there | The device page comes back. The chat cannot: the loader keeps the failure. | same |
| Opens the map of a site under Discovery | 404 for the map's files | `W/topology/TopologyEntry.tsx:11` |
| Was loading a page at the moment of the update | The page looks ready, but no button reacts. No message. Unchanged after 14 seconds. | no handler |
| Clicks while the web restarts | "Bad Gateway" in the whole window; it stays after the server is back | front server |

- **Does it reload by itself?** No. **Can it loop?** No, nothing reloads at all.
- **Typed text:** a ticket reply survives (it is stored). Text in other fields of a page that goes empty is lost; that follows from the code and was not tried for each form.
- The old and the new release behave the same, so the next update shows this again. Tried in both directions for Backup and chat.
- No service worker and no proxy rule plays a part. Pages are sent `no-store`, so a reload always gets the new release.

**Smallest repair (tried, works).** In the same outside script: on `vite:preloadError` and `astro:hydration-error`, reload once, and note the time in `sessionStorage` so that it does not happen twice within a minute. In the test the Vault tab opened by itself after one reload. The half-loaded page came alive after one reload and then stayed.
- After "Start chat" the page reloads, but the dialog does not open by itself. The person clicks again.
- Where a form has unsaved text, show a message with a "Reload" button instead of reloading.
- Also put an error boundary around the Backup tabs, with plain words ("Breeze was updated. Reload the page.") instead of the raw text.

### 3. New web, old API: an unknown filter is dropped and the page does not notice (read; four pages seen with made-up refusals)

**When.** Not in the normal order: the web waits for a healthy API in `deploy/docker-compose.prod.yml`. It happens with `BREEZE_API_IMAGE_TAG` left in place (`docs/agents/merge-and-deploy.md:135`) or when only the API is rolled back. Both are rare, and can then last for days.

**Cause.** The old routes ignore query fields they do not know. The web takes the answer as if the filter had been applied.

*Wrong without a word (worst first)*

| Page | What a person sees | Web | Old API |
|---|---|---|---|
| Patches, the normal view | All patches under "Only patches a device needs"; "select all" takes them all | `W/patches/usePatchCatalog.ts:71-78` | `A/routes/patches/schemas.ts` has no `needed` |
| IOC scans, failed ones of a sweep | Scans of every sweep and state | `W/security/useFleetScans.ts:131` | `A/routes/security/schemas.ts` |
| Agent runs | New filters have no effect | `W/aiAgents/runFilterQuery.ts:85-137` | `A/routes/aiAgents.ts` |
| Configuration policies by feature | All policies | `W/configurationPolicies/policyListQuery.ts:49` | `packages/shared` query schema |
| Sensitive data search | Everything is found | `W/sensitiveData/useFindingsSource.ts:46-69` | `A/routes/sensitiveData.ts` |
| IP history of a device | Filters have no effect, and the list ends at the first page with no "Load more" | `W/devices/DeviceIpHistoryTab.tsx:114-129,167` | `A/routes/devices/hardware.ts` |
| Sorting of API keys, contacts, AI usage | The arrow turns, the order does not | `W/settings/ApiKeyList.tsx:112` and others | |
| New deliverable with an automatic report | Saved without the report | `W/deliverables/DeliverableForm.tsx:331` | |

*Refused or broken, with a message*
- Discovery, Monitoring: "The list could not be loaded", tiles "Unknown" (seen). No `/network/assets` in the old API. `W/networkAssets/networkAssetSource.ts:66`. Printers uses the same source (read).
- Invoices "Sent" and "Outstanding", quotes "Out for signature": "The list could not be loaded. Invalid query" (seen). `W/billing/invoiceListFilter.ts:46`, `W/billing/InvoicesPage.tsx:641`, `W/billing/quotes/QuotesPage.tsx:464`.
- Issuing several invoices: the question cannot be answered, its button stays off. `W/billing/BulkIssueQuestion.tsx:71`.
- Pax8 tab of an organization and access requests of the trust page fail as a whole, because a total is missing. `L/lib/api/pax8Orders.ts:135`, `L/lib/api/trustPageAccess.ts:49-57`.
- Priority, category and type for several tickets are refused. `W/tickets/ticketBulkChange.ts:88-90`.

**`serverFeatures`** (`A/services/serverFeatures.ts`) compares API and worker processes only. Nothing in the web uses it.

**Smallest repair.** Not tried. `/config` publishes the names of the query features the API knows. No list means an old server. The web then hides the filter or says "This needs a newer server". For single pages it is enough that the API repeats the applied filter in its answer.

### 4. A redirect with a fixed `#` throws the old one away (seen)

- `L/pages/integrations/webhooks/index.astro:4`: the old `/integrations/webhooks#webhooks?ownerScope=partner` asks for the webhooks of that owner only (3 of 5 in the made-up data). Now it lands on `/integrations#webhooks` with all of them, and nothing says that the filter is gone.
- `L/pages/integrations/psa/index.astro:4` is built the same way.
- **Repair:** do not name a `#` in the redirect when the address has one. A server cannot see it, so this needs a small page: `location.replace('/integrations' + (location.hash || '#webhooks'))`, as an outside script. Not tried.

### 5. Old web, new API: small things (read)

This is the normal order, and an open old tab keeps it for days.
- **Deny software** now asks a question first. The old page cannot answer it and gets a refusal. The text says "Nothing was saved. Reload the page to see what this changes, then confirm it", which is right. `A/services/softwareInventoryDenial.ts:249-326`. No repair needed.
- **Issue several invoices:** drafts whose time entries have changed are refused. Safe, but the old page does not say why. `A/routes/invoices/bulk.ts:141`.
- **A site found with Ctrl/Cmd+K** has the address `/sites/<id>` now (`A/routes/search.ts:528`). The old web has no such page, so it is a 404 in the minutes between the new API and the new web. An open old tab is fine as soon as the web is new. Repair: send `/settings/sites/<id>` for one more release; the new web already turns it around (`W/layout/CommandPalette.tsx:318`).
- No route of the old web was removed.

### 6. Words that no longer find their page (read; the search was rebuilt in a script, not clicked)

| One types | Language | Page now | Found? |
|---|---|---|---|
| Erkenntnisse | German | Befunde, `/fleet` | no |
| Activity Log, Aktivitätsprotokoll | English, German | Audit Trail, `/audit` | no ("activity" alone finds it) |
| Konfiguration (tab of a device) | German | Angewendete Richtlinien | no (the English "Configuration" finds it) |
| Berichtsersteller | German | `/reports/new` | no |

**Repair:** add the old words in `L/lib/paletteIndex.ts` (the list of extra words; `/audit` is in line 89, and `/dr` in line 77 already does this with "notfallwiederherstellung") and in `L/lib/palettePages.ts:328`.

---

## What changed its place or its name

| What | Before | Now | Does the old place lead there? |
|---|---|---|---|
| Sites | `/settings/sites` | `/sites` | yes, also pinned and recent entries |
| Report builder | `/reports/builder` | `/reports/new` | yes |
| Deprecations | `/admin/system?tab=deprecations` | `/admin/system#deprecations` | yes |
| Webhooks, PSA as own pages | `/integrations/webhooks`, `/integrations/psa` | tabs of Integrations | yes, without the filter (fault 4) |
| Rule for approval security | tab of an organization | Settings, Partner, Security | yes, the old tab explains it and links there |
| Quarantined Devices | menu Administration | menu Fleet | same address |
| Patches | list of all patches | opens with "Only patches a device needs" | box to take it off, and "Show all" when the list is empty |
| Button in the patch list | Deploy | Choose devices to patch | no hint |
| State of a patch | Pending | Not approved | no hint |
| Boot tab of a device | "Collect Now" | gone | no hint |
| Several tickets | one button per action | one list "Change…" | no hint |
| Buttons at the end of a row | each shown | in the row's menu | no hint |
| Invoices, quotes, contracts | a select for the state | filter bar | old links are translated |
| Activity Log in the person's menu | Activity Log | Audit Trail | see fault 6 |
| Tab of a device | Configuration | Applied policies | same address; German word not found |
| AI agents | Scheduled sweeps | Schedules | help page still has the old heading, `D/features/ai-agents.mdx:278` |
| Disaster recovery, German | Notfallwiederherstellung | Disaster Recovery | old word is found |

`L/lib/whatsNew.ts` ends with 0.135.0. Nothing tells a person about the changes above. One entry for the new release would cover most of "no hint".

---

## Looked at and found right

- **Addresses.** 433 from the code and the links of v0.135.0, each opened in both releases, compared by page, tab, filter chips, dialog, messages and requests. Old forms such as `#status=overdue&from=…`, `#jobs.status=failed`, `#assets.status=pending&assets.subnet=…`, `sort=-host`, `#tab=…`, `?severity=critical` turn into the new filter and ask for the right rows. An old filter that cannot be read says so and loads nothing.
- **Links from outside.** 292 from mails, notifications, chat cards, PDFs, phone app, Assist, viewer, add-ins and help pages: no 404. Two were imprecise before as well. Mails about declined agreements open the list without `#status=closed`. Notices about held patches open `/patches` instead of `#held-versions`.
- **Stored choices.** Every key of v0.135.0 still has a reader. Old column choices, order, page size, density, menu state, ticket tab and recent pages were put in and opened: the lists asked with the same size and order as before. The oldest keys of the device list are taken over the same way in both releases (a page size of 500 becomes 200 in both). A recent page `/settings/sites/<id>` becomes `/sites/<id>`. The ticket draft uses the same key and form in both. The separate old keys of the device list (`breeze.devices.*`) are read but never cleared. They do no harm.

## Packages (no file in two of them, each about one day)

1. **The guard for a new release.** Faults 1 and 2, the reload part. New `apps/web/public/release-guard.js`, `L/layouts/Layout.astro`, `apps/web/sentry.client.config.ts` (count instead of dropping). A browser test that swaps two builds under an open tab: switch the customer, look at the `orgId` of the request. **Do this one before the release.**
2. **Parts that could not be loaded say so.** Fault 2, the words. `W/backup/BackupDashboard.tsx`, `W/devices/startChat/useStartChat.tsx`, `W/topology/TopologyEntry.tsx`, `W/remote/VncViewer.tsx`, `W/shared/IslandErrorBoundary.tsx`, the `common.json` files of the languages.
3. **Old addresses.** Faults 4 and 5. `L/pages/integrations/webhooks/index.astro`, `L/pages/integrations/psa/index.astro`, their small script, `A/routes/search.ts`. A test that opens a list of old addresses and compares page and filter, kept for later releases.
4. **The web knows what its server can do.** Fault 3. `A/routes/config.ts`, `L/stores/featuresStore.ts`, then the first table: `usePatchCatalog.ts`, `useFleetScans.ts`, `runFilterQuery.ts`, `policyListQuery.ts`, `useFindingsSource.ts`, `DeviceIpHistoryTab.tsx`. The pages that refuse with a message can wait.
5. **Old words and the news.** Fault 6 and the table of names. `L/lib/paletteIndex.ts`, `L/lib/palettePages.ts`, `L/lib/whatsNew.ts`, `D/features/ai-agents.mdx`.

## Not reached

- An older agent against the new API: not looked at.
- The real API was not run. Faults 3 and 5 rest on reading, and the seen pages used made-up answers. Some pages could not be judged because the made-up answer did not fit: printers, AI usage, `/admin/system`, and records whose id does not exist (one contract, one network asset).
- The terminal, the VNC window, the script editor and the change of language after a swap: read only.
- Typed text in forms other than the ticket reply, at a page that goes empty.
- Side by side, read only as differences: dashboard, reports, contracts, notifications, AI chat. Not compared: Pax8 disconnect, confirmations for "keep removing", autopay, PSA, inheritance of partner settings, time status, manifests of the add-ins, activity search of a device, preview of removing a channel, custom scan without a path.
- The portal was only looked at for how it is served.
- Six languages besides English and German: their renamed words were not compared.
- Old preferences stored on the account (not in the browser): the format was read and is unchanged; not run.

## Private

- one private note for the orchestrator: `W/settings/OrgSettingsPage.tsx`
- one private note for the orchestrator: `W/integrations/IntegrationsPage.tsx`
- one private note for the orchestrator: `A/routes/auditBaselines.ts`
- one private note for the orchestrator: `A/routes/cisHardening.ts`
