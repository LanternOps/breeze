# Handoff: PSA and webhooks have one page each, and the PSA company import tells the truth

Branch `fix/integrations-one-home`, on top of `origin/fix/shared-parts-joined-18`, two commits, pushed. **No pull request was opened**, as asked; its text is below.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/integrations/psa` | K1, second address of the PSA tab | fixed | 301 to `/integrations#psa`, same way as `pages/settings/webhooks/index.astro`; test beside it |
| 2 | `/integrations/webhooks` | K1, second address of the webhooks tab | fixed | 301 to `/integrations#webhooks`; test beside it |
| 3 | `/integrations#psa`, `/integrations#webhooks` | K1, the tabs themselves | was fixed already | `components/integrations/IntegrationsPage.tsx:846-847` mounts both; the page reads `psa&…` and `webhooks?…` as the tab |
| 4 | Organizations board: PSA badge and repair line | K1, link to the old address | fixed | `lib/orgReadiness.ts:355`, used by both |
| 5 | Command palette | K1, links | was fixed already | `lib/palettePages.ts:157,170` |
| 6 | `/settings/integrations/psa`, `/settings/integrations/ticketing`, `/settings/webhooks` | K1, older aliases | was fixed already | they redirect to the tabs directly, no double redirect |
| 7 | Help panel on both tabs | K1, right article | fixed | it opened the general Integrations article on both tabs, see below |
| 8 | `/integrations#psa` → Import companies | K2, green "0 imported, 3 skipped" | fixed | `components/psa/PsaCompanyImport.tsx` uses `importOutcome` |
| 9 | Imports of organizations and contacts | K2, the same rule | was fixed already | `BulkOrgImport.tsx:208`, `BulkContactImport.tsx:261` |

## What was asked for and where it stands

- Both single pages redirect, each with a test: done.
- No link to the old addresses in `apps/web/src`, `apps/docs/src`, `packages/`, `e2e-tests/`: done, searched. The hits that remain in `docs/` are records of earlier test passes and plans.
- Title keys `pages:titles.integrationsPsa` and `integrationsWebhooks`: removed in 8 locales, nothing read them.
- Help link: `getDocsForPath` took the whole text behind `#` up to the first `/` as the tab name, and `/integrations` had no tabs listed. Now `psa` and `webhooks` are listed, and what follows `&` or `?` is ignored. This holds for every page with tabs: `#eventlog&from=…` on a device now finds the article of its tab too. The reviewer checked every mapped page and found none that gets a worse article.
- `settings:bulkOrgImport.summary.allFailed`: removed in 8 locales; only the PSA import read it. `bulkContactImport.summary.allFailed` is another key and stays.
- `no-orphan-pages.txt`: the two lines are gone.

### What an old bookmark does now

Tried in Chromium against the dev server:

| bookmark | opens |
|---|---|
| `/integrations/psa` | `/integrations#psa` |
| `/integrations/psa#connections.sort=connection.asc` | `/integrations#psa`, the lists in their default state |
| `/integrations/webhooks#webhooks?ownerScope=partner` | `/integrations#webhooks`, all owners |

The redirect's own `#` replaces the one of the bookmark. What was behind it is only search, filter, order, page and columns of the two lists, and the owner filter of webhooks; neither page keeps an open ticket or connection in the address. So nothing but the view of the list is lost, and no client redirect was built.

## Deviations

- All rows failed is now a warning, no longer an error, because the decided rule says that nothing imported is a warning. The failures are still listed in red in the window.
- The line that stays in the window had its own full stop; it now shows the same sentence as the message.
- The entry for `/integrations/webhooks` in `docsMapping.ts` is replaced by the tab, since the address never draws a page.
- `Sidebar.structure.test.tsx` no longer names `/integrations/psa` (no page is drawn there). The tests of the PSA lists now stand at the tab's address, and the ticket tests draw the tab.
- No docs text changed: `psa-integrations.mdx` already names `/integrations#psa` and does not describe the message of the import.

## What would have to change in files that are not mine

- `components/psa/PsaConnectionsPage.tsx:38-41,199,548-562` and `components/webhooks/WebhooksPage.tsx:36,54,65,536,560`: both are only mounted with `embedded` now. The prop and the `PageHeader` branch can go, and with them `embedded` in `IntegrationsPage.tsx:846-847`; most tests of `components/psa` then draw what ships.
- `components/layout/Sidebar.tsx`: nothing.
- `docs/testing/ui-coherence/settings/README.md:10-11` lists the two addresses as pages; they are redirects now.

## Review

Review run: in-session reviewer subagent. No correctness bug and no silent failure found. Three low notes: the list state of old bookmarks (described above, left as decided here); most PSA tests draw the variant that no longer ships (the ticket tests were changed, the rest goes with the clean-up above); the change in the help link was tested for `/integrations` only (a test for a device tab was added).

## Checks

| check | result |
|---|---|
| Web tests: `components/{shared,psa,integrations,webhooks,organizations,layout,help}`, all of `src/lib`, `src/locales`, `src/pages`, and every test that reads the source from disk (208 files) | 784 of 784 files, 13390 passed, 1 todo (the whole web suite has 3489 files; the rest is left to CI) |
| `src/components/psa` again after the last test change | 10 files, 201 passed |
| `packages/shared/src/utils` after the last change | 92 files, 2371 passed, 1 skipped |
| `pnpm pre-pr`, after the last change | 67 passed, 1 failed: the API typecheck was killed for lack of memory. Web, shared and docs typecheck (`astro check`) and eslint passed |
| API typecheck alone, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed |
| eslint on the changed web files | passed |
| API tests, contract tests | not run, nothing under `apps/api` changed |

**Seen red first:** 11 web tests (both redirects, the badge, the repair line, `connectorRepairs`, six outcomes of the import: for example "0 imported, 3 skipped." instead of "Nothing was imported: 3 skipped.", and `success` instead of `warning`) and 4 tests of the help link. The device case of the help link was added after the fix and was not seen red.

**Refused calls:** none.

**Not verified:** the two tabs and the import in a browser with data (only the redirects were tried there); Playwright specs were not run, none uses the old addresses or the import.

## What to look at in a browser

1. Signed in as a partner user, open `/integrations/psa`, then `/integrations/webhooks`. Each opens its tab with the menu of the other integrations; Back returns to the page before. No data needed.
2. Open `/integrations/psa#connections.sort=connection.asc`. The PSA tab opens with the default order.
3. On Organizations, with a PSA connection that is switched off or broken: the repair line and the PSA badge of an organization open the PSA tab. Needs a connection and an organization linked to it.
4. On the PSA tab, set a search in the list of connections, then open Help: the article is "PSA Integrations". On Webhooks, choose an owner, then open Help: "Webhooks". Needs one connection and one webhook; the owner filter needs a partner user.
5. PSA tab → row menu → Import companies → Fetch. The mode is **Skip**. Needs a connection whose provider can import, companies with the same name as an organization that exists and is not linked to this PSA yet, and new companies. Steps read in the code of the import (`orgImport/index.ts:582`, `:406`), not tried.
   - Tick only companies with the same name as an organization: amber "Nothing was imported: 1 skipped."
   - Tick a new one and one with a known name: amber "1 imported, 1 skipped."
   - Tick only new ones: green "2 imported."
   - Fetch the same new companies in two windows, import in the first, then in the second: amber "Nothing was imported: 2 failed.", with the reasons in red below.
   - The same sentence stays in the window.

## For the next waves

- Link to `/integrations#psa` and `/integrations#webhooks`, never to the old addresses.
- A tab's article in the help panel is found with list state behind its name. The other tabs of Integrations still open the general article from the help panel; the button on the tab opens the right one (`tabDocsPaths` in `IntegrationsPage.tsx`).

## Decisions for the owner

1. Old bookmarks lose the filter and order of the list. **Recommend keeping it so:** the right tab opens, and only the view of a short list is lost. A small client redirect could join both parts.
2. An import in which every company failed is amber, not red, as in the other two imports. **Recommend keeping it so**, since the failures stand in red below.

3. In Skip mode a company whose match by name was confirmed is reported as "skipped", although its link to the organization is stored. **Recommend** a count of its own ("1 linked") later, for both imports of organizations at once; it needs the API to say which skipped rows were linked. Not changed here.

## Release note

PSA connections and webhooks now each have one page, a tab under Settings → Integrations; old links and bookmarks lead there. Importing companies from a PSA now says clearly when nothing was imported or when some companies were left out, instead of showing a green message.

## Pull request text

fix(web): PSA and webhooks have one page each, and the PSA company import tells the truth

```
## Summary

- `/integrations/psa` and `/integrations/webhooks` redirect to their tab, `/integrations#psa` and `/integrations#webhooks`, so a person always finds the menu of the other integrations. The PSA badge and the repair line on Organizations link to the tab directly.
- The help panel finds the article of the PSA and webhooks tabs, also while a list keeps its search or page in the address.
- The import of companies from a PSA reports its outcome by the same rule as the imports of organizations and contacts: nothing imported is a warning, some imported and some left out is a warning with both numbers, everything imported is a success. Updated companies count as written.
- Title and message keys that nothing uses any more are removed in all 8 locales.

An old bookmark with list state behind `#` opens the right tab with the list in its default state.

## Linked Issues

Refs #14905. This is one part of it; the rest ships separately.

## Merge Danger

**Door:** two-way

**Blast radius:** the Integrations page and the PSA company import

## Type of Change

- [x] Bug fix

## Evidence

- Web tests of the changed folders, `components/shared`, `src/lib`, `src/locales`, `src/pages` and every test that reads the source from disk: 784 of 784 files, 13390 passed, 1 todo
- `src/components/psa` after the last change: 10 files, 201 passed
- `packages/shared/src/utils`: 92 files, 2371 passed, 1 skipped
- `pnpm pre-pr`: 67 passed, 1 failed (the API typecheck ran out of memory beside the other checks). Run alone, `tsc --build tsconfig.src.json` and `tsconfig.tests.json` both pass
- New tests were seen failing first, except one added for the help link on a device tab
- Both redirects tried in Chromium, with and without list state behind `#`

UI coherence (rule 11, one home; rule 9, every action answers): page type List, unchanged. Uses the existing tab, `importOutcome` and the texts of the organization import. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Not verified

- The two tabs and the import in a browser with data
- Playwright specs (none uses the old addresses or the import)
- The rest of the web suite and the API suites, left to CI; nothing under `apps/api` changed

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Is anything left

- **K1: closed**
- **K2: closed**
