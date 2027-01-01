# W20 and W21: IOC Scans without the Threats tab, Security Response with incidents only

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | IOC Scans | W20 two tabs, Scans and Sweeps | fixed | the Threats tab and the detail behind it are gone from the page |
| 2 | IOC Scans | W20 old links to the tab move to the threat list | fixed | `#threats`, with filter and page, with an open threat, with `from`; one `location.replace` each, before anything is drawn or read |
| 3 | IOC Scans | W20 a finished scan with hits links to its device | fixed | "Threats on this device" in Scan History: device of the scan, all four states. The list behind it needs the API |
| 4 | Security Response | W21 the page asks for `kind=tracked` only, the kind filter goes | fixed | |
| 5 | Security Response | W21 `#kind=finding` moves to the threat list | fixed | `#kind=tracked` stays. The list behind it needs the API |
| 6 | Security Response | W21 link "Open threats", hidden without `devices:read` | fixed | opens `/security/threats` as it starts |
| 7 | Security Response | W21 description and empty text speak of tracked incidents, 8 locales | fixed | the heading stays "Security Response"; two tests pin it |
| 8 | Security Response | Back between its pages stays on the page | fixed | it lacked `usePageHistory()` |
| 9 | documentation | the docs named the tab, the filter and the promote link | fixed | `security.mdx`, `incident-response.mdx` |

No pull request is open, as asked. Branch: `feature/15677-open-threats/wave-15686-scans-and-incidents`.

**It may reach `main` only after the server part** (`GET /security/findings` and the rest) and together with or after W17, which adds the page `/security/threats`. Until then the moves and both links open a page that does not exist.

## Pull request text

Title: `feat(web): IOC Scans without the Threats tab, Security Response with tracked incidents only`

```markdown
> **Merge only after the server part (`GET /security/findings`) and the page `/security/threats` (W17) are on `main`.** Old links and the two new links lead there.

## Summary

- **IOC Scans** has two tabs, Scans and Sweeps. Old links to its Threats tab open the same rows in the combined threat list. A scan that ended with hits has the link "Threats on this device".
- **Security Response** lists tracked incidents only. The kind filter is gone, `#kind=finding` opens the threat list, and "Open threats" leads there for people with `devices:read`.
- Both moves are one `location.replace`, on load and when such a link is followed on the open page. Nothing of the old tab is drawn or read first, and Back does not return to the old address. The shared part is `useMoveToThreats`.

## Linked Issues

Refs #15686
Refs #15677

## Merge Danger

**Door:** two-way

**Blast radius:** two web pages (`/security/scans`, `/incidents`)

## Type of Change

- [x] New feature

## UI statement (`docs/agents/ui-coherence.md` section 6)

- Page types: both are existing pages; no page is added.
- Shared parts: `LoadingState`, `ReadRegion`, `EmptyState`, `useHashState`, `usePageHistory`, `findingsHref` and `filterOf` of the threat list.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. The existing tab strip loses a tab.
- New nouns: none.

## Testing

- [x] Added new tests, each seen failing first (moves, Back, links, request, texts)
- `npx vitest run` over `components/security`, `components/incidents`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: 435 files, 8372 tests passed, 1 todo
- `npx astro check`: 0 errors
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped

## Not verified

- No browser run, so no check at 390, 1024 and 1280 px.
- The real `GET /security/findings`: the link of a scan is tested against the test kit.
- The rest of the web suite (2886 files) is left to CI. No API code changed, so no API suite was run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Release note

Threats found by IOC scans are listed under **Threats**: the tab on IOC Scans is gone, and a scan that found something links to the threats of its device. Security Response now shows tracked incidents only and links to the open threats. Old links keep working.

## Decisions for the owner

1. **The scan's link shows all states and all sources of the device, not only open ones from Breeze.** A hit can be in quarantine by the time somebody looks; the default view would then be empty. The text names no number, because the device can have other threats too. Findings of disconnected sources stay hidden, as everywhere in the list.
2. **No link on failed, cancelled or expired scans.** Their result names no threats either. Scans that timed out with hits do have the link.
3. **"Tracked incidents", not "incidents your team works on".** Breeze opens some incidents itself, for example when a caller denies an identity check, so nobody has taken those on.
4. **A move is a full page load**, as the specification asks. `AutomationsRedirect.tsx` warns that a navigation without a click can cut off a running token refresh (#9476). These two pages use the normal layout, like `ContractsTabs` and `WispHomePage`, which do the same. Say if old links should go through a page without the session manager instead.

## Deviations from the plan

- New files: `components/security/useMoveToThreats.ts` (one hook for both pages), `components/security/moveTestKit.ts` (test helper), `components/security/movedPages.ssr.test.tsx` (server render of both pages).
- `pagedLists.test.tsx` and `answersWithoutList.test.tsx` needed no change; they pass.
- Two documentation pages changed, because their text was wrong. W24 still has the full rewrite. `docsIndex.json` was not rebuilt: the script also brings in unrelated differences, because it is behind on `main`.
- The link text reuses `deviceThreats:title`, whose file belongs to W22.

## Where to look in a browser

W17 and the server part are needed for the target page.

1. `/security/scans`: two tabs; Scan History with a scan that has hits. "Threats on this device" stands under the result, in the table and, at 390 px, in the card. Follow it: the list has the device as filter and all states.
2. Open `/security/scans#threats`, `#threats&page=2` and `#threats&threat=<id>` by hand, once in a new tab and once on the open page. The threat list opens once. Back leads to the page before, with its content and not a loading state.
3. `/incidents`, with incidents and without: no kind filter, the link "Open threats" on the right, the empty text. At 390 px the link stays beside the title.
4. `/incidents#kind=finding&page=2`, the same two ways, then Back. `/incidents#kind=tracked` stays.
5. `/incidents` as a person without `devices:read`: no link.

## For the next waves

- **W22:** keep the key `title` in `deviceThreats.json` ("Threats on this device"), or change `FleetScans.tsx` with it.
- **W23, now unused:** `useThreatsTabLinks.ts`; in `scansHash.ts` the threats part, `scansHashAcrossOrgSwitch`, `adoptScansLink`; in `security.json` `securityScansPage.threatsTab` and `.backToThreats`; in `common.json` under `longTail.incidents.IncidentsPage` `description`, `emptyDescription` and `filters`. These locale files belong to other waves, so the keys stayed.
- **W23:** `IncidentsPage.tsx` still has the branch that draws a finding row (source link, promote link, badge for a disconnected integration). The page no longer asks for such rows. It stayed to keep the change small beside the other open pull request.
- **W24:** rebuild `docsIndex.json`.
- No mistake found in `components/security/threats/**`.

## Review

Review run: in-session reviewer subagent. Two findings of low severity, both fixed:

- The texts said that the team had taken on every incident. They now say "tracked".
- A page that the browser brings back from its cache read only part of its address again. It now reads all of it, with a test on each page. Whether a browser does bring these pages back this way was not checked.

The final merge of `origin/main` and the fixes were not reviewed a second time.

## Checks

| check | result |
|---|---|
| folders changed, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and the 200 web test files that read the source from disk, after the last code change and the merge | 435 of 3321 web test files ran; 8372 tests passed, 1 todo |
| `npx astro check` | 0 errors |
| `pnpm pre-pr` (includes lint on changed files) | 62 passed, 0 failed, 0 skipped |
| API suites and typecheck | not run, no API file changed |
| Playwright specs | none uses a control that changed; none was run |

**Seen red first:** two tabs; each of the four old links on load and on the open page; the link of a scan; `kind=tracked` in every request; the link "Open threats"; the texts; Back on an entry the router knows; the page restored from the browser's cache; the paging that wrote into the old address while the next page loads.

In the first wide run two guards failed and were put right: `no-bare-hash-anchor` (the two new links) and `no-wipe-history-state` (the test helper). No allowlist entry was added.

**Refused calls:** none. **Private notes:** none.

## Round 2

Commit `a6a3beaa47` on the feature branch. `main` was not merged.

| point | what changed | seen red |
|---|---|---|
| 1. Old link followed on the open page of Security Response | While the browser moves on, the page draws its heading and the loading state only: no rows, no pager. The list and the device names are not asked for. Back draws the rows and the pager again. The same loading state stands there until the address is read, as on IOC Scans. It appears after the usual 300 ms. | The new test holds the move back on a page with incidents and two pages. Without the change it failed on the old row; with only the pager put back, it failed on the pager. The check that nothing more is asked, neither list nor names, was green before the change too: it only guards. |
| 2. `incident-response.mdx` | One sentence says that "Create incident" needs `alerts:write` and, for a finding of an EDR product, the EDR interface switched on. The link to an incident is described as being there for people with `alerts:read`; others see only that there is an incident. | No test, text only. |
| 3. `IncidentsPage.readStates.test.tsx` | The sample rows are tracked incidents. | Test data only. All its cases passed before and after. |

**Point 2, different from the request.** The code does not look at whether the integration of the product is on. `threats/offeredActions.ts` looks at the build switch `PUBLIC_ENABLE_EDR_INTEGRATIONS`, one for all EDR products, which the published web image does not set. So the sentence names the web image and links to EDR Integrations, where the switch is explained.

The link: the list and the detail draw it when the finding carries the id of its incident. That the id comes only with `alerts:read` is in the shared type and in section 4.8 of the specification; the server part is not on this branch, so it was not seen in server code. One exception: who creates an incident on the page gets its link at once.

**Checks, after the last change**

| check | result |
|---|---|
| `src/components/incidents`, `src/components/security` and the 200 web test files that read the source from disk | 291 test files passed; 6422 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors |
| `pnpm --filter @breeze/docs check` and `build` | 0 errors; built |
| `pnpm test:docs-automation`, `check-customer-pii.sh` | passed |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped |

A first run of `pnpm pre-pr` was stopped by a time limit of its caller, with no failure until then. The result above is a full second run. Nothing was looked at in a browser, and this round had no separate review.
