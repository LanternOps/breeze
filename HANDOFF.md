# Handoff: sites live at `/sites` (#14529, W14 of #14514)

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/sites`, `/sites/<id>` | P1, both pages answer at the new address | fixed | `pages/sites/index.astro` and `[id].astro`: same layout, title key, component. An unknown id or one that is not a uuid shows "This site was not found", as before. |
| 2 | `/settings/sites`, `/settings/sites/<id>` | P2, the old addresses redirect | fixed | 301 with id and query. The router keeps the `#part`, see "The router" below. No link in the app goes over the old address. |
| 3 | sidebar, dashboard, palette | P3, stored addresses | fixed | One rule, `lib/siteAddress.ts`, used for recents, **pinned menu pages** and the palette's search results. |
| 4 | every page | P4, `routeScope` | fixed | `/sites` and `/sites/<id>` are `org-or-all`; no earlier rule matches them. |
| 5 | `/settings`, palette | P5, Settings catalog | fixed | The entry **stays** and points to `/sites`: a search on the Settings page reads only the catalog. The palette shows Sites once. |
| 6 | sidebar | P6, active item | fixed | "Sites" is marked on both pages, "Settings" is not. Seen in a browser. |
| 7 | source | P7, a guard | fixed | Two tests, one per app, see "Deviations". |

- **Pull request:** none opened, as asked. Branch `feature/14514-site-record/wave-14529`, tip `51a354e21e`, level with `origin/main` at the last push.
- **For the orchestrator:** `apps/api/src/data/docsIndex.json` was **not** rebuilt and still names the old address. The docs page it is built from is changed. Rebuild with `scripts/build-docs-index.ts`.

## The router (point 2)

Astro 7.5.3, `astro/dist/transitions/router.js`:

- `fetchHTML`, lines 113-130: the page is read with `fetch`; for a redirected answer only `res.url` is kept, and that has no `#part`.
- `defaultLoader`, lines 395-405: for a redirected answer on the same origin the router takes the fragment of the address that was clicked (`const fragment = preparationEvent.to.hash`), sets `to` to the redirected address, and puts the fragment back.

So in this version the `#part` is kept inside the app too. Checked in Chromium against the dev server with mocked API answers: a click on `/settings/sites/<id>?a=1#details` inside the app ended on `/sites/<id>?a=1#details`, Details open, in the same document with no page load. The same address typed into the browser also arrived with its query and `#details`.

## Other stores of addresses (point 3)

- **Recents** (`stores/recentsStore.ts`): turned into the new address when read. A page saved under both stands once, at its last visit, with its name.
- **Pinned menu pages** (`lib/navPins.ts`, saved on the account; not in the brief): without this, a pin of Sites would have disappeared from the sidebar. It is now shown and can be unpinned. The account's list is rewritten at the next pin or unpin.
- **Palette**: a search result with the old address from an older server opens the record directly, and so do its tabs.
- I looked through the other uses of `localStorage` and `sessionStorage` in `apps/web/src` and found no other saved page address of a site.
- Wisp links are built when read, not stored.

## Deviations

1. **The guard is two tests.** `apps/web/src/lib/__tests__/sitesAddress.test.ts` reads web and shared, `apps/api/src/__tests__/sitesAddress.contract.test.ts` reads the API. One web test reading the API's source fails `ci-area-gating.test.mjs`, and would need a CI rule that runs the web jobs for every API change.
2. **The guard leaves out** `docsIndex.json`, which is generated. `recordRoots.ts` names the redirect's page file (`settings/sites/[id]`, no leading slash), which is not an address.
3. **The record's redirect** takes the id from the address, not from `Astro.params` as in `automations/[id].astro`. With `params`, an id with an escaped line break answered 500.
4. **`DashboardLayout.astro`**: the thin bar at the top of the page is chosen by address. `/sites` has the colour of `/organizations`; under `/settings` it was grey. Without this line there would be no bar.
5. **A second Playwright spec** used the address and is adapted: `config-policy-unsaved-guard.spec.ts`. `sites-reachability.spec.ts` has one new test for the redirects.
6. `ui-audit/routes.test.ts` only used the address as an example; it now uses `/settings/users`.

## Checks

| Check | Result |
|---|---|
| Seen red first | web 49 of 51 files (104 tests), API 1 file, shared 2 files; each for the old address or the missing rule. The API guard was seen red with the old address put back. |
| Web: every file that names the address, all of `lib`, `stores`, `locales`, `components/{layout,shared,settings,sites,organizations}`, and all 202 files that read from disk | 1,040 of 3,336 files passed, 18,060 tests, 1 todo |
| API `search.test.ts` | 49 passed |
| API contract tests (`npx vitest run contract`) | 295 files, 9,702 passed, 3 skipped. Run before the new API guard was added; that one passed by itself (2). |
| API integration `search*`, real database | 7 files, 61 passed |
| Shared `docsMapping`, `wisp` | 2 files, 114 passed |
| `e2e-tests/ui-audit/routes.test.ts` | 10 passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 65 passed, 0 failed, 0 skipped (ESLint and the API, web, shared and docs typechecks included) |

After the 1,040-file run only the web guard test changed; it was run again (11 passed). The first `pre-pr` failed on `ci-area-gating.test.mjs`, which led to deviation 1.

**Review run: in-session reviewer subagent.** Nothing of high or medium severity, four low:

- docs index not rebuilt: left for the orchestrator;
- wrong script name in a comment: fixed;
- loose address checks in the Playwright spec: fixed, they compare the exact path;
- the guard does not read `ee/`, `e2e-tests/`, mobile or docs: left, the brief names three folders. The reviewer's search of the repository found no other use there.

**Refused calls:** none.

## Not verified

- The Playwright specs were **not run**. They were only listed, which shows that they load.
- The browser check used the dev server and mocked answers, not a production build or a real API.
- The rest of the web suite and the API unit suite are left to CI.
- `tsc` in `e2e-tests` reports errors in three files this branch does not touch; none in the changed ones.

## Look at in a browser

1. Open `/settings/sites`: it becomes `/sites`, "Sites" is marked in the sidebar, "Settings" is not.
2. Open a bookmark `/settings/sites/<id>#details`: it becomes `/sites/<id>#details` with Details open.
3. Before the update, pin Sites and open a site. After it, the pin is still there, and the site stands once under Recent and opens directly.
4. Ctrl/Cmd+K, "sites": one result for the list. The name of a site: the record and its tabs open.
5. `/settings`, search "sites": the card opens `/sites`.

## What the next waves must know

- A link to a site is `entityHref('site', id)` or one from `lib/siteLinks.ts`. A branch that still names the old address fails one of the two guards after it is merged with this one. That includes tests with the address in an expectation.
- `/settings/sites` must stay a redirect; `lib/siteAddress.ts` stays as long as saved pins and recents can hold the old address.
- The web console should not be older than the API: an older console has no page at `/sites/<id>`, which the new API sends in search results and Wisp links.

## Release note

Sites now have their own address: the list is at `/sites` and each site at `/sites/<id>`. Old links, bookmarks, pinned pages and recent items keep working.

## Decisions for the owner

1. **Breadcrumb of the record.** It still reads "Settings → Sites → name". Recommend dropping "Settings", as Sites is under Fleet. Left because the brief limits each change to the address.
2. **Browser title of the record.** It is still "Site Settings", as the brief asks for the same title. "Site" would fit better and needs all 8 locales.
3. **Colour of the thin bar** on the two pages (deviation 4): the colour of Organizations was chosen.

## Pull request text

**Title:** `feat(web): sites live at /sites; the former addresses redirect`

```markdown
The list of sites moves from `/settings/sites` to `/sites`, and a site's record from `/settings/sites/<id>` to `/sites/<id>`. This is the last wave (W14) of the site record.

Refs #14529, #14514

## What changes

- **Pages:** both answer at the new address with the same layout, title and permission.
- **Redirects:** the former addresses answer 301 and keep the id and the query. The `#part` is kept by the browser, and inside the app by Astro's router.
- **Saved addresses:** recent items and pinned menu pages saved under the former address are read as the new one (`lib/siteAddress.ts`), so a pin of Sites stays and a site does not stand twice under Recent. A search result from an older server opens the record directly.
- **Links:** sidebar, command palette, Settings catalog, entity links, site links, search API, Wisp links, docs mapping and the docs page name the new address.
- **Settings catalog:** the Sites entry stays, so that a search on the Settings page still finds it.
- **Sidebar:** on both pages "Sites" is the marked entry, not "Settings".
- **Guard:** one test in web (web and shared source) and one in the API fail when the former address is named again.

No read, permission or visible text changes. The thin bar at the top of the two pages takes the colour of Organizations, because it is chosen by address.

**UI coherence:** rule 11 (one home, old addresses redirect). No new page, list, filter or overlay. No setting is added or moved.

## Evidence

- New and changed tests seen failing first: web 49 files, API 1, shared 2.
- Web: 1,040 of 3,336 test files passed (18,060 tests): every file that names the address, `lib`, `stores`, `locales`, `components/{layout,shared,settings,sites,organizations}` and every test that reads source from disk.
- API: `search.test.ts` 49 passed; contract tests 295 files, 9,702 passed, 3 skipped, plus the new guard, 2 passed; integration `search*` 7 files, 61 passed.
- Shared: 2 files, 114 passed.
- `astro check`: 0 errors. `pnpm pre-pr`: 65 passed, 0 failed.
- Chromium against the dev server with mocked API answers: typed and in-app visits to a former address arrive at the record with query and tab; the marked sidebar entry, the pin and the recent item are right.

## Not verified

- The Playwright specs were adapted, and one test for the redirects was added; they were not run.
- No check against a production build.
- The rest of the web suite and the API unit suite are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
