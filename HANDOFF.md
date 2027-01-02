# Trial: each page loads its own texts

Branch `trial/texts-for-each-page`, from `origin/fix/shared-parts-joined-60`. Nothing of it is meant to be merged as it is. kB are gzip unless it says "raw"; 1 kB = 1000 bytes. A number that was not measured is marked **(guess)**.

| Point | State |
|---|---|
| 1. Measure the catalogues and what each page really reads | done, section 1. One number of the brief is wrong: 747 kB is the size **after** compression (746,762 bytes). Before compression it is 2,476,359 bytes, so the problem is three times as large in the memory of the browser as it reads, but not on the line |
| 2. Compare at least three ways | done, section 2 (four ways; two of them built and measured) |
| 3. Build the recommended way, measure it | done, section 3. Built for every page, not only for the frame, the sign-in, `/settings` and `/tickets` (see Deviations) |
| 4. The plan for the rest | done, section 4 |

**The answer in short.** A build step writes into each source file exactly the English texts that the file names. JavaScript: sign-in 935 → 213 kB, `/settings` 1321 → 647 kB, `/tickets` 1584 → 962 kB, the middle page 646 kB less. No further request, no React error, no list that a person keeps.

**The gain is smaller than it looks.** The kB halve, the time does not. With a fast line, `/settings` and `/tickets` in English show no gain that stands out from the noise. With a line of 10 Mbit/s they are usable 16 to 20 % earlier, and the sign-in 46 %. What stays is the 346 to 602 scripts of a page; they cost more than the texts did.

## 1. What is there and what is read

Each catalogue in English. "Pages that read it" and "before the page is alive" are counted over the 68 addresses of `e2e-tests/narrow-windows/pages.ts`, with a counter in i18next, in the built application.

| Catalogue | kB raw | kB | Pages that read it | … before it is alive |
|---|---|---|---|---|
| settings | 446.5 | 132.9 | 67 | 62 |
| devices | 289.2 | 85.2 | 32 | 14 |
| policies | 191.6 | 58.2 | 3 | 1 |
| billing | 147.7 | 41.6 | 14 | 2 |
| common | 136.6 | 41.3 | 67 | 67 |
| backup | 132.1 | 37.8 | 1 | 1 |
| security | 130.2 | 37.9 | 9 | 2 |
| integrations | 95.9 | 26.7 | 2 | 1 |
| admin | 81.4 | 25.1 | 13 | 9 |
| scripts | 62.9 | 18.7 | 4 | 1 |
| ai | 59.0 | 19.0 | 67 | 13 |
| reports | 56.9 | 17.3 | 0 | 0 |
| tickets | 53.1 | 16.2 | 8 | 3 |
| flows | 49.4 | 15.9 | 2 | 1 |
| remote | 49.1 | 14.9 | 16 | 10 |
| patches | 48.4 | 14.1 | 3 | 0 |
| alerts | 46.2 | 13.7 | 8 | 4 |
| monitoring | 40.1 | 12.5 | 3 | 2 |
| organizations | 38.5 | 11.6 | 12 | 4 |
| topology | 34.2 | 10.9 | 10 | 9 |
| discovery | 25.0 | 8.1 | 3 | 1 |
| ticketImport | 24.5 | 7.8 | 0 | 0 |
| auth | 23.1 | 7.5 | 68 | 68 |
| aiOperator | 21.9 | 7.3 | 0 | 0 |
| pages | 14.0 | 4.9 | 67 | 64 |
| approvals | 13.1 | 4.3 | 1 | 0 |
| errors | 12.7 | 4.8 | 1 | 0 |
| vulnerabilities | 12.3 | 3.5 | 0 | 0 |
| deliverables | 12.0 | 3.8 | 2 | 0 |
| callerVerificationTech | 10.9 | 3.7 | 0 | 0 |
| fleetDesign | 9.7 | 3.3 | 0 | 0 |
| toolSources | 8.7 | 3.2 | 0 | 0 |
| peripherals | 7.0 | 2.3 | 0 | 0 |
| checklists | 4.5 | 1.7 | 1 | 0 |
| networkAssets | 4.3 | 1.5 | 0 | 0 |
| quick | 4.2 | 1.7 | 0 | 0 |
| scriptSchedule | 3.0 | 1.1 | 0 | 0 |
| threatActions | 2.6 | 1.0 | 0 | 0 |
| restorePoints | 1.8 | 0.8 | 0 | 0 |
| trustCenter | 1.7 | 0.7 | 1 | 0 |
| factsSecurity | 1.7 | 0.6 | 5 | 2 |
| threatFilters | 1.5 | 0.7 | 0 | 0 |
| threatDrawer | 1.1 | 0.5 | 0 | 0 |
| threatSources | 1.0 | 0.4 | 0 | 0 |
| callerVerification | 1.0 | 0.5 | 0 | 0 |
| threats | 0.8 | 0.4 | 0 | 0 |
| factsOnedrive | 0.8 | 0.3 | 4 | 1 |
| edrOverview | 0.6 | 0.3 | 0 | 0 |
| contactResponsibilities | 0.6 | 0.3 | 10 | 1 |
| threatIncident | 0.2 | 0.1 | 0 | 0 |
| deviceThreats | 0.0 | 0.1 | 0 | 0 |
| incidentsPage | 0.0 | 0.0 | 0 | 0 |
/login :: auth
/settings :: common auth settings pages ai
/tickets :: common auth pages settings tickets ai
/ :: common auth settings pages admin ai alerts devices remote security

All together: 2,420 kB raw and 729 kB as single files; 746,762 bytes as the one file of today. German: 2,855 kB raw, 843 kB.

| Page | Texts that are read | … their size | … before it is alive | Catalogues |
|---|---|---|---|---|
| `/login` | 27 | 1 kB | 8 | auth (one of common) |
| `/settings` | 246 | 4.5 kB | 217 | common, auth, settings, pages, ai |
| `/tickets` | 266 | 4.1 kB | 147 | the same and tickets |
| `/` | 1286 | 16 kB | 156 | 14 |
| middle of the 68 | | 4.6 kB | | 10 |
| most | | 20 kB | | 18 |

So a page reads about 1 % of what it loads.

## 2. The ways

| | (a) each page loads the catalogues it names, before its parts come alive | (b1) split by section, one file each | **(b2) split by key, inside each source file: built** | (c) the texts that the server drew come with the page |
|---|---|---|---|---|
| English texts on `/settings` | 206 kB if only the catalogues that are read are named, 291 kB if all that its files open (9 files) | 1321 → 1082 kB in all (measured) | 1321 → 647 kB in all (measured) | about 5 kB in the HTML |
| Requests | + 5 to 9 | 346 → 510 (measured) | no more | no more |
| Time | one more round trip before anything is alive **(guess)** | not measured; the number of requests is already the brake | section 3 | not measured |
| Page change without reload | needs a hook before the swap (`astro:before-preparation`), else the new parts come alive without texts | by itself, with the code | by itself, with the code (seen, no text missing) | the new page must bring its texts and they must be added before the swap |
| A part that loads later | its catalogue must be in the list of the page, or the part waits for it | by itself | by itself | **not solved**: the server did not draw it. `/tickets` reads 119 of its 266 texts later, `/` 1130 of 1286 |
| A text whose catalogue is missing | the key shows, or the part waits for ever if its load fails | cannot be missing without the code | the same; a text that the build step does not see shows its key. The tests find it (section 4) | the key shows |
| The tests | each test that draws a part has to load first | no change | no change; the same tests run a second time as the guard | no change, and they see nothing of it |
| The other seven languages | the same files as today, fewer of them | as (b2) | the whole catalogues as today. First those that the page names, the others when the browser is idle | the same trick would work and is where (c) is strong |
| What a person keeps up to date | a list for each of 232 pages | nothing | nothing | nothing |
| Breaks | waiting at the top of a module stops other modules in some browsers | the command palette of the header names one title of nearly every catalogue, so the frame pulls many sections | a key that is put together in a way that the build step cannot read | the HTML grows; English and language must come from one place |

**Recommended: (b2).** It is the only one that solves the late parts, the page change and the requests together. (c) can come on top of it later for the other languages.

How it works, in `apps/web/src/lib/i18n/`:

- `namedTexts.mjs` reads a file with the TypeScript parser and lists the texts it names: whole keys, `` `chip.${x}` `` as a beginning, constants, a choice between two words, keys in lists that another file translates.
- `textsForEachFile.mjs` is the Vite plugin. It writes `addTexts({…})` into the first line, so line numbers stay.
- `loadedTexts.ts` is the one store that i18next reads. `nameTexts('ns:key')` names a text by hand.
- `everyText.ts` loads all texts, as today. It is used wherever the plugin is not: the web server, `astro dev`, the tests. **Without the one line in `astro.config.mjs` nothing changes for a person, so taking that line out is the way back.**

A text that two files name is twice in the build: all scripts of the application together 41.5 → 42.6 MB raw, the same number of files.

## 3. Measured

CPU 4 times slower, empty cache, five runs, the middle one, HTTP/2. "Alive": the parts of the page answer. "Full": the words of its own answer are there. Each cell is before → after.

**The line costs nothing**

| Page | Language | Alive, ms | Full, ms | Scripts | kB |
|---|---|---|---|---|---|
| `/login` | English | 629 → 578 | 695 → 649 | 43 → 43 | 935 → 213 |
| `/settings` | English | 1468 → 1590 | 2030 → 1846 | 346 → 346 | 1321 → 647 |
| `/tickets` | English | 1800 → 1836 | 2819 → 2746 | 457 → 457 | 1583 → 961 |
| `/login` | German | 585 → 428 | 968 → 605 | 95 → 95 | 1797 → 1075 |
| `/settings` | German | 1447 → 1310 | 2742 → 2407 | 398 → 398 | 2183 → 1509 |
| `/tickets` | German | 1771 → 1720 | 3297 → 3096 | 509 → 509 | 2446 → 1823 |

**10 Mbit/s, 40 ms**

| Page | Language | Alive, ms | Full, ms | kB |
|---|---|---|---|---|
| `/login` | English | 1527 → 820 (−46 %) | 1583 → 858 (−46 %) | 935 → 213 |
| `/settings` | English | 2447 → 1955 (−20 %) | 2696 → 2412 (−11 %) | 1321 → 647 |
| `/tickets` | English | 2884 → 2421 (−16 %) | 3833 → 3114 (−19 %) | 1583 → 961 |
| `/login` | German | 1515 → 787 (−48 %) | 2548 → 1050 (−59 %) | 1797 → 338 until full, 1075 later |
| `/settings` | German | 2390 → 1956 (−18 %) | 4138 → 3436 (−17 %) | 2183 → 1509 |
| `/tickets` | German | 2868 → 2434 (−15 %) | 4981 → 4082 (−18 %) | 2446 → 1823 |

- **The noise is large where the line costs nothing.** The five runs of one cell lie up to 600 ms apart (once, 1400 ms). There, the English `/settings` and `/tickets` have no proven gain. An earlier round on the same build showed 3 to 4 % for both.
- With HTTP/1.1 and 10 Mbit/s, measured once with an earlier state, nothing was won on the two frame pages (`/settings` full 3505 → 3546 ms, `/tickets` 4811 → 4741 ms): the many requests are the brake.
- **React's error 418:** `e2e-tests/narrow-windows` on the trial build: English 144 of 144 passed; German 139 passed, 5 skipped, none failed.
- The counter on all 68 addresses: no text that was asked for and not there, no error in the console.
- **Page change without reload** (four changes, English and German): no text missing. In German three of the four give React's error 418 **before and after** this change: `/settings` → `/tickets`, `/tickets` → `/settings`, `/tickets` → `/billing/quotes`. The header stays and speaks German, while the new page was drawn in English. Not changed here; `narrow-windows` does not see it, because it opens each address anew.

Every page, before → after, the sizes of its scripts:

| Page | Scripts | kB before | kB after | | Catalogues read |
|---|---|---|---|---|---|
| `/` | 430 → 430 | 1463 | 857 | -41 % | 14 |
| `/alerts` | 493 → 493 | 1651 | 1064 | -36 % | 11 |
| `/alerts/:id` | 378 → 378 | 1368 | 700 | -49 % | 12 |
| `/alerts/delivery` | 369 → 369 | 1374 | 706 | -49 % | 11 |
| `/alerts/monitors` | 403 → 403 | 1414 | 772 | -45 % | 11 |
| `/approvals` | 358 → 358 | 1344 | 697 | -48 % | 10 |
| `/backup` | 400 → 400 | 1428 | 771 | -46 % | 11 |
| `/billing/invoices` | 394 → 394 | 1398 | 731 | -48 % | 9 |
| `/billing/invoices/:id` | 387 → 387 | 1404 | 743 | -47 % | 9 |
| `/billing/quotes` | 392 → 392 | 1392 | 722 | -48 % | 9 |
| `/billing/quotes/:id` | 390 → 390 | 1594 | 941 | -41 % | 9 |
| `/configuration-policies` | 393 → 393 | 1393 | 725 | -48 % | 11 |
| `/configuration-policies/:id` | 498 → 498 | 1701 | 1113 | -35 % | 12 |
| `/contracts` | 394 → 394 | 1391 | 722 | -48 % | 9 |
| `/devices` | 455 → 455 | 1592 | 997 | -37 % | 17 |
| `/devices/:id#activities` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/:id#alerts` | 602 → 602 | 2095 | 1638 | -22 % | 18 |
| `/devices/:id#details` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/:id#hardware` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/:id#overview` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/:id#patches` | 602 → 602 | 2095 | 1638 | -22 % | 18 |
| `/devices/:id#performance` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/:id#scripts` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/:id#security` | 602 → 602 | 2095 | 1638 | -22 % | 18 |
| `/devices/:id#software` | 602 → 602 | 2095 | 1638 | -22 % | 17 |
| `/devices/groups` | 474 → 474 | 1647 | 1065 | -35 % | 14 |
| `/devices/unassigned` | 382 → 382 | 1381 | 715 | -48 % | 10 |
| `/devices/unassigned#:id` | 382 → 382 | 1381 | 715 | -48 % | 10 |
| `/flows` | 396 → 396 | 1399 | 735 | -47 % | 9 |
| `/integrations` | 424 → 424 | 1544 | 913 | -41 % | 10 |
| `/jobs` | 404 → 404 | 1412 | 751 | -47 % | 10 |
| `/login` | 43 → 43 | 935 | 213 | -77 % | 2 |
| `/organizations` | 388 → 388 | 1420 | 755 | -47 % | 9 |
| `/organizations/:id#activity` | 575 → 575 | 2038 | 1553 | -24 % | 11 |
| `/organizations/:id#billing` | 575 → 575 | 2038 | 1553 | -24 % | 10 |
| `/organizations/:id#contacts` | 575 → 575 | 2038 | 1553 | -24 % | 11 |
| `/organizations/:id#devices` | 575 → 575 | 2038 | 1553 | -24 % | 17 |
| `/organizations/:id#documents` | 575 → 575 | 2038 | 1553 | -24 % | 10 |
| `/organizations/:id#overview` | 575 → 575 | 2038 | 1553 | -24 % | 14 |
| `/organizations/:id#service` | 575 → 575 | 2038 | 1553 | -24 % | 11 |
| `/organizations/:id#sites` | 575 → 575 | 2038 | 1553 | -24 % | 10 |
| `/organizations/:id#tickets` | 575 → 575 | 2038 | 1553 | -24 % | 10 |
| `/organizations/:id#trust` | 575 → 575 | 2038 | 1553 | -24 % | 11 |
| `/organizations/:id#users` | 575 → 575 | 2038 | 1553 | -24 % | 10 |
| `/pam#requests` | 390 → 390 | 1400 | 756 | -46 % | 11 |
| `/patches` | 486 → 486 | 1687 | 1109 | -34 % | 15 |
| `/profile` | 358 → 358 | 1369 | 702 | -49 % | 9 |
| `/scripts` | 409 → 409 | 1434 | 773 | -46 % | 10 |
| `/scripts/:id` | 431 → 418 | 1514 | 825 | -45 % | 10 |
| `/security` | 360 → 360 | 1443 | 771 | -47 % | 11 |
| `/security/scans` | 417 → 417 | 1452 | 799 | -45 % | 11 |
| `/settings` | 346 → 346 | 1321 | 647 | -51 % | 9 |
| `/settings/api-keys` | 384 → 384 | 1387 | 719 | -48 % | 10 |
| `/settings/billing#documents` | 374 → 374 | 1364 | 699 | -49 % | 9 |
| `/settings/catalog` | 406 → 406 | 1429 | 770 | -46 % | 9 |
| `/settings/custom-fields` | 379 → 379 | 1376 | 708 | -49 % | 9 |
| `/settings/enrollment-keys` | 375 → 375 | 1366 | 695 | -49 % | 9 |
| `/settings/partner` | 396 → 396 | 1605 | 966 | -40 % | 9 |
| `/settings/roles` | 375 → 375 | 1367 | 696 | -49 % | 9 |
| `/settings/ticketing` | 383 → 383 | 1393 | 733 | -47 % | 9 |
| `/settings/users` | 376 → 376 | 1387 | 719 | -48 % | 9 |
| `/settings/variables` | 377 → 377 | 1378 | 708 | -49 % | 9 |
| `/sites` | 395 → 395 | 1395 | 726 | -48 % | 9 |
| `/software-inventory` | 469 → 469 | 1662 | 1102 | -34 % | 11 |
| `/tickets` | 457 → 457 | 1584 | 962 | -39 % | 9 |
| `/tickets/:id` | 457 → 457 | 1584 | 962 | -39 % | 16 |
| `/tickets/new` | 356 → 356 | 1335 | 663 | -50 % | 9 |
| `/timesheet` | 363 → 363 | 1354 | 688 | -49 % | 9 |

The ten addresses of one device and the eleven of one organization are one page each. `/scripts/:id` loads one large part late, so its number moves from run to run (825 to 1484 kB seen); do not build on it.

## 4. The plan for the rest

The build step already covers every file, so "the rest" is not page by page work. It is: switch it on, hold it with a guard, and then take away what is still too much.

| Step | Files | What it brings | Risk |
|---|---|---|---|
| 1. Guard on: the web tests run with only the named texts | `apps/web/vitest.config.ts` and one line in 6 tests | nothing for a person yet; every new text is checked from here on | low: seen with all 3811 test files |
| 2. Plugin on | `apps/web/astro.config.mjs`, 2 lines | all numbers of section 3 | the one below |
| 3. Take out `lib/i18n/trial/` or move what stays to a test folder | 8 | no dead files | none |
| 4. Files that name large groups they hardly use: `FilterValueEditor.tsx` and `software/PolicyForm.tsx` (76 kB raw each), `lib/auditFormat.ts` (48), `approvals/approvalToolName.ts` (48), `aiAgents/catalogLabels.ts` (39), `admin/serverCodeLabels.ts` (37), about 8 trust files (18 each) | about 14 | up to 40 kB on the pages that load them **(guess)** | low |
| 5. The other languages by key as well: a file with texts beside each page or part | the plugin, `index.ts` | in German a page still loads about 860 kB of texts, most of them when idle. Perhaps 600 to 700 kB less **(guess)** | middle: more requests, or texts in the HTML |
| 6. Fewer scripts for each page | the build, not the texts | the larger gain in time **(guess)**: 346 scripts on the lightest page with a frame | its own task |

Steps 1 and 2 belong into one change, 1 first. No order of pages is needed.

**The guard.** `lib/i18n/trial/setup.ts`, 24 lines: a text that is in a catalogue and that no loaded file names fails the test that reads it, with the address of the text in the message. With the plugin in the normal test configuration it holds for each test that draws something. The full run of all web tests has shown what it is worth: it found three gaps that the 68 opened pages had not (the alert filter of a job, the reason of a pending payment, the warning and the hidden views of the topology map). All three are closed.

**The risk.** 682 calls of `t()` in 294 files have a key that is neither written nor begun at the call. The build step finds these keys where they are written, in lists of the same or another file. Where a key is put together in a new way, and no test draws that place, a person sees the key. In this trial the analyser missed texts in seven places; the pages showed three, the tests three and the reviewer one. For a single case there is `nameTexts('ns:key')`.

**What it saves for each page:** the table in section 3. Least 457 kB (22 %, a device), middle 648 kB, most 722 kB (77 %, sign-in). In time: see "The gain is smaller than it looks".

## Deviations

- **Built for every page, not for two.** The plugin does not know pages, only files. Holding it back to the sign-in and two pages would have been more code than letting it work everywhere, and the savings of all 68 addresses are measured and not guessed.
- **Switched on only through `lib/i18n/trial/astro.config.mjs`.** `apps/web/astro.config.mjs` is not mine. The normal build of the branch is as before.
- The frame, the sign-in, `/settings` and `/tickets` needed no change of their own files.
- No new words, no language file touched.
- The first design, a file for each section, was built, measured (+ 165 requests) and thrown away.

Two changes in `index.ts` also work without the plugin. The catalogues of the other languages load one by one, so one that fails leaves only its own texts in English; before, one failure left the whole page in English. And after a change of language, catalogues that no loaded part names come when the browser is idle.

One weak point that stays: if such a later catalogue fails, nothing tells the person; its texts are English until the next page.

## Checks

| Check | Result |
|---|---|
| All web tests with only the named texts, before the last correction | 3811 files of 3811 ran, 66,430 tests; 30 files red: 12 tests of `lib/i18n` and 6 others that read a catalogue themselves, 8 through real gaps, 3 through a fault of the guard (a plural asked for without a number), corrected, 1 the file guard below |
| The same after the correction: folders flows, devices, partnerSettings, tickets, auth, layout, topology, automations, billing | 1036 files of 3811 ran; 1033 passed, 3 red, all three of the 6 that need one line |
| The 17 red files outside `lib/i18n` again, then the 6 with that line and all of `lib/i18n` | the other 11 green; then 36 of 36 files, 509 tests, green. The 6 tests are not changed in the branch |
| Normal configuration: every web test that reads the source from disk, and `lib/i18n` | 263 files of 263 ran; 262 passed, 1 red: `no-unreachable-files`, because no configuration that is mine imports the plugin. With the two lines below and without `trial/` it is green (tried) |
| `npx astro check` | 7353 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 81 of 82 passed. `golangci-lint` could not start, because `pcap.h` was not installed; run again with it: 0 issues |
| `narrow-windows` on the trial build | English 144 of 144; German 139 passed, 5 skipped |
| API, contract, integration tests | not run: no route, service or table is touched |
| One reviewer | 8 points: 7 right and fixed, 1 a suspicion (the build could drop less unused code), measured: 2.6 % more raw JavaScript in all, same number of files |

The full run was not repeated after the last correction. Instead all 118 files whose texts changed were compared: 554 texts more, 122 fewer, the fewer ones in three files, and the tests of their folders are in the second row.

**Seen red first:** the rules of the analyser (module missing, then each rule by itself; the last three: a choice inside a key, a colon in a name, a whole key from a variable); "groups that stand in a list"; "stay English when their catalogue does not come"; "are not asked for in a language that was never loaded"; React's 418 on a device page, whose Astro page hands a key to its island.

## To look at in a browser

Build with `cd apps/web && NODE_ENV=production npx astro build --config src/lib/i18n/trial/astro.config.mjs`, then start as always. The fault to look for is the same each time: a word like `list.empty` in place of a text.

1. Sign-in, with a wrong password, and with a second factor. Data: a user with a second factor.
2. `/settings` → `/tickets` → one ticket → back, without reload, in English and in German. Data: one ticket with a checklist.
3. A job with an event trigger and a typed alert filter: the names of the kinds and severities. Data: one job.
4. An invoice with automatic payment whose exclusion is pending: the reason. Data: such an invoice.
5. The topology map with more devices than the automatic arrangement takes: the warning. Data: a large site.
6. Change the language in the profile from English to German and back, then open the command palette (Ctrl+K) at once.
7. German, with the request for one catalogue blocked in the developer tools: only its texts are English, the rest is German.
8. Ctrl+K on a phone, and a screen reader on the sign-in: nothing may differ from today.

## Decisions for the owner

1. **Take it?** Recommended: yes, as steps 1 to 3 in one change. The sign-in gains nearly half its time on a middling line, the others a sixth to a fifth, and no one keeps a list. If only fast lines count, it is not worth the analyser (221 lines that someone has to understand).
2. **The guard in the normal tests or as a second run?** Recommended: in the normal tests. A second run costs the whole web suite again. Against it: a test that reads a catalogue itself needs `import '@/lib/i18n/everyText'`.
3. **The other languages (step 5)?** Recommended: later, as its own trial, after step 2 is in use.
4. **The number of scripts (step 6)?** Recommended: next after this. It is the larger brake for every page with a frame.
5. **React's 418 after a page change in German**, there today: recommended as its own small task, with a page change added to `narrow-windows`.

## Lines for files of others

`apps/web/astro.config.mjs` (tried):

```js
import { textsForEachFile } from './src/lib/i18n/textsForEachFile.mjs';
// vite.plugins:
plugins: [textsForEachFile(), tailwindcss(), browserModuleLimit(), sharedTreeShaking()],
```

`apps/web/vitest.config.ts` (tried in `lib/i18n/trial/vitest.config.mjs`; move `trial/setup.ts` to `src/__tests__/namedTexts.setup.ts` and correct its imports):

```ts
import { textsForEachFile } from './src/lib/i18n/textsForEachFile.mjs';
// plugins: add
textsForEachFile({ everywhere: true }),
// test:
setupFiles: ['src/__tests__/setup.ts', 'src/__tests__/namedTexts.setup.ts'],
```

First line of these six tests (tried):

```ts
import '@/lib/i18n/everyText';
```

`components/configurationPolicies/featureTabs/containmentIssueKey.test.ts`, `components/devices/deviceWording.test.ts`, `components/devices/hardware/hardwareHealthCopy.test.ts`, `components/layout/CommandPalette.copy.test.tsx`, `components/monitoring/attachWords.test.ts`, `lib/scopeConfirmMessage.test.ts`

`docs/agents/testing.md`, in the list of the web guards:

> - **Every text is named** (`src/__tests__/namedTexts.setup.ts`): in the browser each file brings only the English texts that its source names (`src/lib/i18n/namedTexts.mjs`). A test that reads another one fails with the address of the text. Write the key out, or begin it (`` `chip.${state}` ``), or name it with `nameTexts('ns:key')`. A test that reads a catalogue itself imports `@/lib/i18n/everyText`.

`apps/docs`: nothing, a person sees no difference.

## Release note

Pages load less: the sign-in page loads about three quarters less JavaScript, most other pages about half. On slow connections they can be used sooner. (Only when steps 1 and 2 are merged.)

## Pull request text

**perf(web): each file brings the English texts that it names**

Every page loaded all English texts, 747 kB compressed, and read about 1 % of them.

A Vite plugin now writes into each source file the English texts that the file names. They arrive with the code: no further request, and a part that loads later, or a page change without reload, brings its own. Nobody keeps a list. The web server and `astro dev` go on loading all texts.

| | JavaScript | Usable at 10 Mbit/s, CPU 4 times slower |
|---|---|---|
| `/login` | 935 → 213 kB | 1527 → 820 ms |
| `/settings` | 1321 → 647 kB | 2447 → 1955 ms |
| `/tickets` | 1584 → 962 kB | 2884 → 2421 ms |

With a fast connection the frame pages show no gain that stands out from the noise.

Guard: the web tests run with only the named texts, and a test that reads a text which no file names fails with its address.

The catalogues of the other languages now load one by one: one that fails leaves only its own texts in English.

Way back: take `textsForEachFile()` out of `astro.config.mjs`.

Refs #14905
