# Handoff: patches, small page faults

PR: #15514, https://github.com/LanternOps/breeze/pull/15514 (branch `fix/patch-pages-say-more`, `Refs #14968, #14905`). Open, not merged.

## Findings

| # | Finding | Result | One line |
|---|---|---|---|
| 1 | F1, install limited to the chosen patches | needs the API | `POST /patches/install` takes only `deviceIds`; the page already says that all approved patches are installed |
| 2 | F8, open job and page of the job list in the URL | fixed | `#jobs&job=<id>` and `jobs.page` |
| 3 | F9, organization of a job | fixed | A linked Organization column with all organizations selected, or when a listed job is of another one than the selected. The open job itself does not name it: left, `PatchJobDetail.tsx` |
| 4 | F15, Compliance column of the rings always empty | fixed | The column is removed; a value in it needs the API |
| 5 | F19, ring editor is a dialog | fixed | A view of its own at `#rings/<id>` and `#rings/new` |
| 6 | F20, tables of their own, patch list loaded whole | needs the API | The tables of Rings and Jobs are left, see below |
| 7 | F14, devices as rows of their own | needs the API | That is the popup of a patch. The open job is left, `PatchJobDetail.tsx` |
| 8 | SF2, messages in English | fixed | Failures of scan, device read and export, unknown operating system, dates. Rest: see "Left" |

None of the eight was fixed already.

## Needs the API

- F9: `orgId` on `GET /patches/jobs`, so that the list is that of the selected organization.
- F1: a list of patch ids in `POST /patches/install`.
- F15: a compliance value in `GET /update-rings`. `GET /update-rings/:id/compliance` is no substitute: it counts only patches approved by hand, and answers 100% for a ring with no devices or no approved patches.
- F20: a search, a filter on approval status and sorting by operating system and approval in `GET /patches`.
- F14: display name, site and organization in `GET /patches/:id/devices`.
- SF2: reasons that the server words itself are English.

## Left

- `PatchJobDetail.tsx` (not mine): organization of the open job, the shared device list, the raw status of a result.
- F20: Update Rings still draws its own table; Jobs uses `ResponsiveTable`, not the shared list.
- `PatchInstallHistory.tsx` shows the raw status of a patch; it belongs to the device record.
- The Turkish "New Ring" uses the word for jewellery; elsewhere it is "halka".
- `components/settings/unsavedForms.tsx` asks about unsaved input with a capture `hashchange` listener added on mount. In the ring editor that same pattern came too late in Chromium, where jsdom hid it. Not tried on the settings pages; worth a look in a browser.

## Look at in a browser

- `/patches#jobs`, all organizations selected, jobs of two organizations: the Organization column. Open a job, copy the address into a new tab.
- `/patches#jobs`, page 2, open and close a job: still page 2.
- `/patches#rings` at 1024 and 390 px: edit and delete stay in view, no Compliance column.
- `/patches#rings/<id>`: change the name, press Back: one question, the input stays. Then Discard.
- `/patches#rings/new`: save, press Back: no empty form.
- `/patches#rings/<id that does not exist>`: not found, with a link to the list.
- `/patches` in German: start a scan that fails.

## Review

Review run: in-session reviewer subagent. It read the diff and ran nothing. One high, one medium, two low defects and a list of missing tests; all four defects are fixed. Of the missing tests, a change of organization with unsaved input was not added for this page. A browser check afterwards found two more, both fixed: the question on Back came too late, and the actions of a ring were out of view at 1024 px.

## Checks

| Check | Result |
|---|---|
| `src/components/patches`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, three shards, `main` merged in | 258 files, 4,367 passed, 1 todo, 0 failed |
| `pnpm pre-pr` (contracts, eslint, `astro check` for web) | 59 passed, 0 failed. `main` moved once more after it, without touching these folders; `astro check` (0 errors), eslint on the changed folders and the suites above were run again on the final tree |
| Docs search for changed controls | `update-rings.mdx` and `patch-management.mdx` changed |
| Chromium with made-up API answers, 390, 1024 and 1280 px | no sideways scroll on Jobs, open job, Update Rings, editor; Back with unsaved input asks once, no reload |

Seen red first: the tests of the job address, the job page, the Organization column, the removed Compliance column, the ring editor and its address, the translated messages, the not-found link, Back without a reload, Back after a save, and a save that ends while the question is open. Six tests of the editor were red under the listener order of Chromium. The new tests of the permission states and of a second read of the rings were green at once: they pin behaviour that was already there in this branch. The exact German texts were first asserted after a fault in the test setup was mended.

Refused calls: none.

## Not verified

- Nothing against a real API or a seeded stack.
- Playwright specs not run; `patch-held-versions.spec.ts` uses the ring editor and was read only.
- The whole web suite is left to CI; no API suite and no API typecheck was run, as no API code changed.
- Translations not read by native speakers.
- Browsers other than Chromium.

## Decisions for the owner

1. The Compliance column is removed rather than filled. Should the API send a value, and which one?
2. The ring editor and an open job close on a change of organization, and their address goes with them.
3. Escape and a click beside the form no longer close the ring editor, as it is not a dialog now.
4. The PR has one main commit for the page, a second one with the fixes from review and browser, and a merge of `main`.

## Release note

Patches: an open patch job and an update ring now have an address you can share, the Jobs tab names the organization of each job when more than one is shown, and the update ring editor is a full view that asks before it drops unsaved changes.

## Round 2

Reviewed commit `44a85d9e55`; the fixes are in `75a6868cb3`, on the same branch and PR. All points held.

| # | Point | Result |
|---|---|---|
| 1 | Jobs of other organizations with one selected | Fixed: the column also shows when a job is of another organization than the selected one. `orgId` on `GET /patches/jobs` is under "Needs the API", here and in the PR |
| 2 | The chosen ring is lost through a job or the ring editor | Fixed: an address of a tab that carries no ring leaves the chosen one as it is; the patches are not read again |
| 3 | The save waits for the read of the rings | Fixed: true as soon as the save is answered; the rings are read without waiting |
| 4 | A save drops filter, search and sort of the Patches tab | Fixed as proposed. The new Discard would have dropped them too; it has a test of its own |
| 5 | The next Back opens the discarded editor | Fixed: Discard replaces the entry. Cancel and the link to the list ask before they change the address, so they leave no second entry either |
| 6 | The guard relies on being the first `hashchange` listener | Fixed with a `claimSamePageHistory` claim that goes first. It puts the address back at `popstate`, before any `hashchange`, so the order of those listeners no longer matters |
| 7 | Tests | Real `history.back()` for the job links and for a job opened from the list; reload, change of organization and Back to another page with Stay for the ring editor |

One case of point 5 remains: a link from outside the editor to another tab of the page, then Discard. Back then opens the editor once more, unchanged and without the discarded input, as an ordinary visited address.

**Seen red first**

- 1: the foreign row had no organization.
- 2: three tests (job closed, job left by Back, editor cancelled): the address had lost the ring.
- 3: the editor stayed open while the read of the rings hung.
- 4: the search was gone after a save; the same for Discard, before its fix.
- 5: three tests (Back, Cancel, link to the list): the next Back showed the editor.
- 6: with `useHashState` used elsewhere first, no question came.
- 7: green at once, all of them. They pin behaviour that held already.

**Checks, on the final commit, with `main` merged in**

| Check | Result |
|---|---|
| The named web suites, three shards | 259 files, 4,383 passed, 1 todo, 0 failed |
| `pnpm pre-pr`, with eslint and `astro check` | 59 passed, 0 failed |
| Chromium with made-up API answers, 1280 px | points 1 to 5, and Back to another page with Stay: as described above |

**Not verified**

- Point 6 with the real AI chat dock open in a browser; it is covered by a test only.
- Nothing against a real API. Playwright specs not run. The whole web suite is left to CI.
- No second review of these changes was run in this session.

**Refused calls:** none.
