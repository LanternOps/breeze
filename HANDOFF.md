| Point | Result |
|---|---|
| 1. A list read of more than 60 seconds blocks Refresh or the row actions | **Fixed now** on the six pages named, and in two more places with the same mistake: `billing/shared/useCursorPages.ts` (invoices, quotes and contracts kept loading for ever) and `software/SoftwareInventory.tsx` (old status stayed after a change). One helper, `wasReplaced` in `hooks/requestLimit.ts`. No guard: it cannot be exact (see Deviations). |
| 2. A change to the documentation can break a test that it does not run | **Fixed now** for `docsMapping.test.ts` and for four more readers in the same position. One reader is left, `.github/scripts/postgres-compat.test.mjs` (see "Lines for files of others"). |
| 3. Questions that read in several steps share 30 seconds | **Fixed now** in `AddToPolicyDialog`, `MoveUserToOrgDialog`, `OrgUsersTab`, `TargetSummary`. `PamRuleModal` untouched. |
| 4a. Dock: focus that returns to the page after a change of page closes an open dock | **Left: not red.** The dock stayed open after a change of page, with the focus on `<main>`, on a control of the new page, and on the return of the window. Nothing in `DockShell` closes on focus. |
| 4b. Dock: `header [aria-pressed]` also fits the sound button | **Fixed now.** The three buttons carry `data-dock-toggle`. |
| 4c. Palette and an open drawer or dialog have the same layer | **Left: not red.** All are drawn at the end of `<body>` when they open, so the palette comes later and lies on top. It had the focus and the keys, Escape closed only the palette, and the focus went back into the window below. |
| 4d. A dashboard without cards loses its links with "Recently viewed" | **Fixed now.** The card stands above the links. |
| 4e. `startNewFrameInEnglish`: a race for other languages | **Fixed now.** The change that the first page still had planned is dropped when a new frame comes. |
| 4f. `u-min-h-px-420` is missing | **Fixed now**, with a test for all 1201 classes of `minHeightPxClass()`. |
| 4g. `stage.ts` passes over every React error 418 | **Fixed now.** Only a difference in a text on `/timesheet` passes. In a full run no other page raised it. |
| 4h. Two names of one time zone count as different | **Fixed now** in both services. |

Branch: `fix/repairs-shared-parts`, from `origin/fix/shared-parts-joined-58`. No pull request is open.

## Deviations

- **More commits than points.** One commit for each point, then three from the review and one that corrects the types of two new tests. The branch was pushed already, so nothing was rewritten.
- **Point 1, no guard.** `signal.aborted` in a `catch` is right where the signal has no limit of its own. A guard would report correct code, for example in `useScriptRuns.ts`, `SendingDomainsAdmin.tsx`, `CatalogItemsTab.tsx`, `useConversations.tsx`, `useInitiators.tsx` and `useApproverNames.ts`.
- **Point 2, more than the one line.** The scan that should report such a reader did not recognise a folder written with a slash at its end. Corrected, it named `docsMapping.test.ts` and `aiToolsDocs.test.ts`. The review found three readers that the scan still cannot see, because they build the path from pieces or from the working directory: `policyAutomationEventTypes.contract.test.ts`, `connections/registry.test.ts`, `timeSyncManagementDocs.test.ts`. They have lines now; the scan does not protect those lines.
- **Point 3, the walk over the pages of the sites is written out in three places**, because `lib/fetchAllSites.ts` is not mine. The lines below remove that again.
- **Point 4d reverses an existing test** that said the links stay away while the recently viewed card is there. The text is the existing one beside the tickets ("Nothing else on the dashboard for your role"), so there is no new text in any language.
- **Point 4h, only for finding the id.** The check whether `triggers` and the legacy fields disagree still compares the spelling. Otherwise a person who changes only the spelling would have the old one kept in the list and the new one in the legacy field.
- **Point 4h also changes one old behaviour.** In a configuration policy, a trigger sent with its own id now keeps it when an equal trigger without an id stands before it in the list. Flows did this already.

## Checks

| Check | Result |
|---|---|
| Web tests: the folders of all changed files, and every test that reads the source from disk | 1,122 of 3,786 files: all passed (20,859 tests, 1 skipped, 1 todo) |
| API tests: the two services, everything that imports them or the services around them, the flows services, the routes of flows and configuration policies | 185 files: all passed (4,588 tests) |
| Integration tests that use those services, with a real database | 39 files: all passed (583 tests) |
| `node --test .github/scripts/*.test.mjs` | 1,716 of 1,716 |
| All mapped readers of the documentation (`run-reader-tests.mjs`) | API 16 files and web 6 files passed. Node: 121 passed, **1 failed**: "guided --upgrade warns when it replaces a manifest it cannot read" in `scripts/release/release-image-consumers.test.mjs`. It takes the right to read a file away, and the run had the rights to read every file. Nothing under `scripts/` is changed. The run stops there, so `docsMapping.test.ts` was run alone: 223 passed. |
| `npx astro check` | 0 errors |
| `pnpm pre-pr` | 80 passed, **2 failed**. The type check of the web found two mistakes in two new tests; they are corrected, and `astro check` and ESLint for those files passed afterwards. `golangci-lint` could not build a package because the header `pcap.h` was missing; nothing under `agent/` is changed. The whole command was not run a second time. |
| Narrow windows, on a new build | 143 of 143 |
| RLS coverage and session-context contract suites | Not run: no table, policy or database access is changed. |
| Review | One reviewer, one round: four findings, all corrected except the one reader under "Lines for files of others". |

## Seen red

- Point 1: 8 of 8 tests in `hooks/listReadersEnd.test.tsx`; 1 in `useCursorPages.test.ts` (an `AbortError` in place of the `TimeoutError`); 1 in `SoftwareInventory.ticks.test.tsx` (the title kept its old status).
- Point 2: three exact lists after the new line; with the scan corrected and the lines taken out, the scan named `aiToolsDocs.test.ts` and `docsMapping.test.ts`.
- Point 3: 15 of 18 in `hooks/stepReadersEnd.test.tsx` (the question failed after 30 seconds in total; some requests did not end with the dialog).
- Point 4b: 2 in `DockShell.keyboard.test.tsx` (the chat that opens by itself took the focus from the sound button; Close gave the focus to it).
- Point 4d: 1 in `DashboardPage.noCards.test.tsx` (no links).
- Point 4e: 1 in `newFrameLocale.test.ts` (`de-DE` while the islands still hydrated).
- Point 4f: `pixelClasses.test.ts` named exactly `420`.
- Point 4g: the new test in `narrow-windows.spec.ts` (a 418 for other HTML passed).
- Point 4h: 1 in `triggerIds.test.ts` and 1 in `configPolicyAutomationTriggers.zones.test.ts`; after the review 3 more (a close match took the id of an exact one).
- The tests for 4a and 4c were green at once and were deleted again.

## To look at in a browser

1. Patches of a device, History: block `/devices/<id>/patches/history` in the network tools so that it never answers, press Refresh, wait 60 seconds. Refresh can be pressed again. Data: a device with one patch job.
2. Invoices, Quotes and Contracts: the same with their list address. After 60 seconds the list says that it could not be read and offers Retry. Data: none.
3. Software inventory: approve a title while `/software-inventory` does not answer. After 60 seconds the list is read again and shows "Allowed". Data: one title without a status.
4. Users, Move to another organization, on a slow line: each page of the organizations and sites may take up to 30 seconds. Data: more than 200 organizations or sites.
5. Notifications open, focus on the sound button, then let the chat open by itself ("Open session" from another place). The focus stays on the sound button. Data: a person who may use Breeze AI.
6. On a phone (under 640 px): open Help from the account menu, go to another page, open the notifications, close Help. The focus goes to the account menu and not to the sound button. Data: none.
7. Dashboard as the built-in role Partner Billing after opening one quote: "Recently viewed" stands above "Nothing else on the dashboard for your role" with its links, also at 360 px. Data: one quote.
8. Sign in with the language German on a slow line, and watch the console: no React error 418. Data: an account with the language set to German.
9. The palette over an open drawer and over an open dialog (Ctrl+K from a field in it): the palette lies on top, Escape closes only it. Data: any device.

## Decisions for the owner

1. **Should a list of triggers and its legacy fields that name one zone by two names still be refused as a conflict?** Recommendation: leave it. It needs a caller that sends both forms with different spellings, and the message tells them what to do.
2. **Should the scan of the documentation readers also understand paths built with `join(...)` or from the working directory?** Recommendation: yes, as a small piece of work of its own. Three readers were found only by reading.

## Lines for files of others

`apps/web/src/lib/fetchAllSites.ts` (and the same in `fetchAllOrganizationsFrom`, `lib/fetchAllOrganizations.ts`): give each page its own limit when the caller sends a signal. Then the three copies in `MoveUserToOrgDialog`, `OrgUsersTab` and `TargetSummary` can go back to `fetchAllSites`.

```ts
import { withRequestLimit } from '../hooks/requestLimit';
// inside fetchAllPages, in place of the request and `return response.json()`:
const read = async (signal?: AbortSignal | null) => {
  const response = await fetchWithAuth(`${path}${separator}page=${page}&limit=${limit}`, signal ? { ...init, signal } : init);
  if (!response.ok) throw new ListFetchError(response.status, `Failed to fetch sites (status ${response.status})`);
  return response.json();
};
return init?.signal ? withRequestLimit(init.signal, read) : read();
```

`apps/web/src/components/pam/PamRuleModal.tsx`: its questions that read in several steps need `{ eachRequest: true }` in `useRead` and `withRequestLimit(signal, …)` around each request, as in `AddToPolicyDialog.tsx`.

`.github/scripts/run-reader-tests.mjs`: it refuses tests under `.github/`, so `.github/scripts/postgres-compat.test.mjs`, which reads `deploy/production.mdx`, cannot have a line in the map yet. The pattern in `plan()` would become `/^(apps|packages|ee|scripts|\.github)\/…/`, and the map would get `.github/scripts/postgres-compat.test.mjs apps/docs/src/content/docs/deploy/production.mdx`.

Documentation: nothing to change.

## Release note

- Lists recover when the server does not answer: Refresh and the actions of the rows can be used again after a minute, and invoices, quotes and contracts offer Retry instead of loading for ever.
- Dialogs that read many organizations or sites no longer give up after 30 seconds in total on a slow connection.
- People whose role has no dashboard cards keep their links to other pages when something was viewed recently.
- A flow or an automation keeps the history of a schedule when it is saved with another name of the same time zone.

## Pull request text

**Title:** fix: lists and dialogs recover from a slow server, and small repairs to the frame

**Body:**

Refs #14905

Repairs to the shared parts, found in a review of the code before it goes to `main`.

- **Lists:** a read that the list ends after 60 seconds was taken for one that a newer read had replaced, so pages skipped their clean-up. `wasReplaced` tells the two apart. This frees Refresh and the row actions, and lets invoices, quotes, contracts and the software titles recover.
- **Dialogs:** a question that reads in several steps gives each request its own 30 seconds (`useRead`, option `eachRequest`).
- **CI:** a change to the documentation runs five more tests that read it.
- **Dock:** it knows its own buttons by a mark, and no longer takes the sound button of the notifications for one of them.
- **Dashboard:** a role without cards keeps its links beside "Recently viewed".
- **Language:** a planned change no longer lands while a new frame hydrates.
- **Styles:** the missing class `u-min-h-px-420`, with a test for all classes of that function.
- **Narrow-window test:** only the known difference on the timesheet passes as React error 418.
- **Triggers:** a schedule sent without an id keeps its id when its time zone has another name of the same zone.

No migration, no new setting, no change to who may do what.
