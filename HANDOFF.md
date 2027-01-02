# Handoff: a trial, fewer scripts for each page

Branch: `trial/fewer-scripts-for-each-page`, from `fix/shared-parts-joined-67`. No pull request is open.

**Result in three sentences.** `/settings` loads 31 scripts instead of 268, a device 321 instead of 558. The pages become usable about 2 to 10 % sooner on a slow line, and up to about 25 % sooner for `/settings` on a faster line, where the spread is as large as the gain. The count promised far more than that: two thirds of what `/settings` loads is one script with the English texts (728 of 1,074 kB), and this trial does not touch it.

| Point | State | Note |
| --- | --- | --- |
| 1. Measure the seven pages | fixed now | `e2e-tests/page-scripts/`; numbers below |
| 1. Line, reading, React | fixed now | three traced visits for each page, the middle one |
| 2a. The builder puts small scripts together | compared, left | kilobytes about double; with (b) scripts import each other in a circle |
| 2b. The frame in a few fixed scripts | fixed now | built for the whole application |
| 2c. The page names its whole chain | fixed now | 192 pages |
| 2d. Fewer islands, `client:idle`, `client:visible` | compared, left | `idle` shows no clear gain; `visible` is unsafe today, see "Deviations" |
| 2. Cache after a release, guard, order of modules | fixed now | the cache has a cost that the count does not show |
| 3. Build it and measure five runs | fixed now | 210 visits, no failed visit, no error in a page |
| 3. `narrow-windows` in English and German | fixed now | both pass |
| 4. The plan and the guard | fixed now | `count.mjs --check` with `limits.json`; the CI line is for somebody else's file |

Every time and size below was measured, except where it says "guess" or "by reading". kB is gzip unless it says raw. Times are for a CPU that is 4 times slower, in Chromium, with the made-up API, which answers at once.

## 1. What the pages load

Before, from the built files:

| Page | Scripts | kB raw | kB | under 1 / 2 / 5 / 10 kB raw | Longest chain |
| --- | --- | --- | --- | --- | --- |
| sign-in | 40 | 3058 | 935 | 11 / 18 / 25 / 30 | 5 |
| dashboard `/` | 374 | 4026 | 1294 | 219 / 274 / 324 / 346 | 5 |
| `/settings` | 268 | 3580 | 1137 | 169 / 205 / 234 / 248 | 5 |
| `/tickets` | 427 | 4545 | 1457 | 242 / 301 / 361 / 387 | 5 |
| `/devices` | 404 | 4429 | 1426 | 229 / 292 / 347 / 369 | 6 |
| a device | 558 | 6160 | 1929 | 303 / 387 / 471 / 501 | 4 |
| a quote | 324 | 4534 | 1425 | 197 / 238 / 278 / 296 | 5 |

After:

| Page | Scripts | kB raw | kB | under 1 / 2 / 5 / 10 kB raw | Longest chain |
| --- | --- | --- | --- | --- | --- |
| sign-in | 20 | 3058 | 930 | 6 / 9 / 10 / 12 | 4 |
| dashboard `/` | 137 | 3980 | 1228 | 69 / 90 / 111 / 120 | 5 |
| `/settings` | 31 | 3542 | 1074 | 19 / 21 / 22 / 22 | 3 |
| `/tickets` | 190 | 4492 | 1388 | 92 / 116 / 148 / 161 | 5 |
| `/devices` | 167 | 4378 | 1358 | 79 / 108 / 134 / 144 | 6 |
| a device | 321 | 6091 | 1854 | 153 / 204 / 258 / 276 | 4 |
| a quote | 87 | 4492 | 1360 | 47 / 55 / 65 / 70 | 4 |

- **Scripts that every one of the seven loads:** 29 (903 kB) before, 9 (897 kB) after. With a frame: 266 (1135 kB) before, 29 (1072 kB) after. 18 of those 29 are under 1 kB: most are the files of the 17 islands of the frame, which Astro needs one by one.
- **The fixed scripts, kB raw / kB:** words 2403 / 728, frame 460 / 138, react 218 / 67, start-packages 204 / 60, start 123 / 33, alone 76 / 25, frame-packages 21 / 7, router 16 / 5, alone-packages 10 / 3.
- **All 166 pages with a frame:** the middle one goes from 320 to 83 scripts and from 1221 to 1157 kB; the largest from 559 to 322 scripts. The whole build goes from 1553 to 1316 scripts.
- **Pages without a frame** load fewer scripts. Their kB change between −1 % and +4 %, with two exceptions: `/verify/[token]` 845 → 927 kB and `/automations` 75 → 134 kB.
- The HTML grows by the named scripts: `/settings` 8.7 → 9.0 kB, a device 7.5 → 12.7 kB (measured on a build shortly before the last one).

### How much of the scripts has run when the page is usable

| Page | of all, before / after | without the texts, before / after | Scripts of which less than a quarter ran, before / after |
| --- | --- | --- | --- |
| sign-in | 84 % / 84 % | 24 % / 26 % | 22 / 9 |
| dashboard | 77 % / 76 % | 42 % / 41 % | 77 / 36 |
| `/settings` | 82 % / 82 % | 45 % / 44 % | 46 / 2 |
| `/tickets` | 68 % / 68 % | 33 % / 32 % | 116 / 80 |
| `/devices` | 72 % / 72 % | 40 % / 39 % | 86 / 53 |
| a device | 58 % / 57 % | 31 % / 30 % | 154 / 123 |
| a quote | 71 % / 70 % | 38 % / 37 % | 55 / 20 |

The texts count as "ran" because they are one large value; it does not mean that the page uses them. By far the largest script with idle code is `DeviceDetailPage`: 754 kB raw, of which 15 % ran. `TicketsPage` has 259 kB raw and 11 %, `RichTextEditor` on a quote 454 kB raw and 22 %. `node page-scripts/count.mjs` lists the scripts; `where.ts` prints the three with the most idle code for each page.

### Line, reading, React

10 Mbit/s with 40 ms, ms, before → after. Of three traced visits the middle one. Tracing itself costs time, so these visits are not comparable with the table of five runs.

| Page | Usable | Waiting for scripts (line) | Reading and starting scripts | React and the components | Style and layout | Rest |
| --- | --- | --- | --- | --- | --- | --- |
| sign-in | 1883 → 1668 | 1107 → 1019 | 382 → 295 | 91 → 61 | 166 → 168 | 137 → 126 |
| dashboard | 4293 → 3987 | 1440 → 971 | 699 → 704 | 734 → 829 | 646 → 744 | 774 → 738 |
| `/settings` | 2657 → 3239 | 1417 → 1080 | 537 → 892 | 161 → 200 | 282 → 569 | 261 → 498 |
| `/tickets` | 3865 → 3577 | 1600 → 1222 | 709 → 730 | 590 → 677 | 485 → 471 | 481 → 476 |
| `/devices` | 4601 → 4365 | 1591 → 1458 | 763 → 790 | 961 → 989 | 544 → 555 | 743 → 573 |
| a device | 5884 → 5566 | 1758 → 1316 | 1043 → 1000 | 1754 → 1849 | 701 → 658 | 628 → 742 |
| a quote | 4065 → 3984 | 1582 → 1319 | 838 → 729 | 663 → 750 | 608 → 657 | 373 → 529 |

"Rest" is the browser itself, other code, cleaning up memory and waiting after the last script.

- On this line, waiting is 30 to 59 % of the time before, reading and starting 16 to 21 %, React 5 to 30 %.
- **The change shortens only the waiting.** Reading and React stay the same within the spread, because the same code still runs.
- `/settings` was *slower* in this set (3239 ms against 2657 ms), although it was faster in the five runs. Its time after the change jumps between about 950 and 2130 ms from visit to visit on a free line (five runs). I do not know why. Do not promise a number for `/settings`.

## 2. The ways, compared

Three runs, ms until usable, the middle one. All variants ran in turn. With three runs, differences under about 10 % say nothing.

| | before | (c) named only | (b) frame only | (b) + (c) + small parts joined | (b) + (c) + notices `idle` | **(b) + (c), built** |
| --- | --- | --- | --- | --- | --- | --- |
| Scripts: settings / tickets / device | 269 / 428 / 561 | the same | 29 / 188 / 321 | 30 / 104 / 170 | as built | 31 / 190 / 324 |
| kB, as the browser loaded them | 1141 / 1474 / 1953 | the same | 1068 / 1395 / 1868 | 1120 / 1499 / 1912 | as built | 1073 / 1400 / 1872 |
| First page, 10 Mbit/s: settings | 2685 | 2999 | 2411 | 2415 | 3058 | 2230 |
| tickets | 4061 | 3441 | 3801 | 3386 | 3912 | 3385 |
| device | 6340 | 5962 | 6504 | 6568 | 5577 | 5948 |
| First page, 1.6 Mbit/s: settings | 8236 | 7826 | 7969 | 8036 | 7409 | 7739 |
| tickets | 10531 | 10279 | 10096 | 10821 | 9688 | 9476 |
| device | 15087 | 15507 | 15000 | 15230 | 13847 | 14171 |
| Second page, 1.6 Mbit/s: settings → tickets | 3749 | 2925 | 3558 | 3122 | 2830 | 2798 |
| tickets → quote | 3539 | 3100 | 3149 | 2808 | 2862 | 2934 |
| device → tickets | 2305 | 1928 | 2316 | 1951 | 1869 | 1803 |

**(a) The builder puts small scripts together.** The lock file has astro 7.5.3, vite 8.4.6 and rolldown 1.6.0. `experimentalMinChunkSize` belongs to Rollup and does not exist here. The option of this version is `output.codeSplitting` with `entriesAware` and `entriesAwareMergeThreshold`. I read it in the types that rolldown 1.6.0 itself ships (`define-config-*.d.mts`); its web page could not be reached from here. Merging up to 20 kB gave `/settings` about 155 scripts, but 2254 kB instead of 1137, because pages then load parts of others. Up to 2 kB: 242 scripts and 1620 kB. Together with (b), at 5 and 20 kB, scripts imported each other in a circle and the build guard stopped it. `inlineChunks` was not tried.

**(b) The frame as a few fixed scripts.** It brings the whole fall in the count and about 60 kB less, because small files compress badly. Alone it saves little time. It costs the cache (see below).

**(c) The page names its whole chain.** It brings most of the gain for the second page. Alone it would put up to 560 lines into the HTML of a device. Astro names nothing for islands today.

**(b) + (c) + small parts joined.** Half the scripts again, but 30 to 100 kB more and not faster. Dropped.

**(d) Fewer islands, `idle`, `visible`.** `client:idle` for the notices of the frame showed no gain that stands out of the spread. `client:visible` is unsafe: `lib/i18n/index.ts` waits only for islands with `load` and `idle` before it changes the language. An island that starts later would meet German texts over English HTML (by reading).

### For each way

| | Second page after the first | One changed line after a release | `everyPageImports.test.ts` | Order in which modules run |
| --- | --- | --- | --- | --- |
| (a) | not measured in time | not measured | reads the source, not touched | builder's choice; circles are possible |
| (b) | settings → tickets 160 scripts, as before | worse for the frame, see below | passes | a shared script runs all its modules at once, see "Risk" |
| (c) | the same scripts, asked for together | no effect | passes | unchanged |
| (d) | no effect | no effect | passes | the notices start later |

### What one changed line costs in the cache

I changed one line, built again and compared the file names. Scripts and kB that a visitor has to load again:

| Changed line in | Files with a new name, before / after | `/settings`, before / after | `/tickets`, before / after | a device, before / after |
| --- | --- | --- | --- | --- |
| `TicketsPage.tsx` | 1 / 1 | 0 / 0 | 1, 70 kB / 1, 70 kB | 0 / 0 |
| `Sidebar.tsx` | 7 / **385** | 6, 52 kB / 17, 142 kB | 5, 50 kB / 51, **333 kB** | 5, 50 kB / 98, **631 kB** |
| an English text | 678 / 697 | 69, 929 kB / 22, 929 kB | 154, 1211 kB / 131, 1216 kB | 225, 1661 kB / 205, 1549 kB |

**This is the price of the change.** The name of a script follows from its content, and every script that uses the frame contains the frame's name. A line in the sidebar therefore renames all of them.

Today it costs nothing in practice: of the last 13 steps between two release tags, 9 changed an English text, and every step that changed the frame or a store was one of those 9. An English text already renames about half of all files today. **As soon as the texts load in another way, the texts no longer hide the price, and it becomes real.** Step 4 of the plan is the answer.

## 3. Before and after, five runs

ms until usable: the middle one (lowest to highest). Before and after ran in turn. 210 visits, none failed.

First page, empty cache:

| Page | Free, before | after | 10 Mbit/s 40 ms, before | after | 1.6 Mbit/s 150 ms, before | after |
| --- | --- | --- | --- | --- | --- | --- |
| sign-in | 803 (759–1044) | 701 (653–854) | 1748 (1703–1821) | 1601 (1567–1690) | 7010 (6869–7022) | 6335 (6273–6366) |
| dashboard | 2995 (2628–4143) | 2622 (2342–2921) | 3822 (3688–4905) | 3518 (3326–3838) | 9855 (9610–10523) | 9503 (9412–10073) |
| `/settings` | 1767 (1647–2136) | 1307 (949–2128) | 2587 (2244–2946) | 1959 (1698–2111) | 8128 (7791–8643) | 7376 (6982–7598) |
| `/tickets` | 2548 (2420–3359) | 2216 (2066–3532) | 3423 (3280–4530) | 3403 (3187–3654) | 10363 (10105–10652) | 9453 (9269–9684) |
| `/devices` | 3216 (2831–3859) | 3002 (2752–3880) | 4431 (3975–4907) | 4050 (3986–5314) | 11165 (11072–11561) | 10781 (10732–10939) |
| a device | 4547 (4061–5887) | 4673 (3867–5558) | 5635 (5197–8022) | 5127 (4749–7507) | 15007 (14678–15692) | 13748 (13482–14870) |
| a quote | 2679 (2633–2945) | 2493 (2179–2695) | 4008 (3873–4323) | 3632 (3479–4894) | 10745 (10718–11286) | 10443 (10114–10458) |

Second page:

| From → to | Scripts, kB before → after | Free, before | after | 10 Mbit/s, before | after | 1.6 Mbit/s, before | after |
| --- | --- | --- | --- | --- | --- | --- | --- |
| sign-in → dashboard (whole load) | 344, 405 → 128, 341 | 3151 (2868–3806) | 2762 (2510–3797) | 2978 (2738–4754) | 2500 (2439–3366) | 4152 (3946–4846) | 3637 (3468–4227) |
| dashboard → devices | 69, 213 → 69, 210 | 1826 (1677–2110) | 1761 (1464–2273) | 2279 (1947–3380) | 1859 (1697–2325) | 3774 (3561–3876) | 3255 (3221–3264) |
| settings → tickets | 160, 336 → 160, 329 | 1310 (1064–1601) | 1024 (996–1497) | 1440 (1306–1757) | 1111 (984–1419) | 3067 (2991–3298) | 2728 (2698–2934) |
| tickets → quote | 33, 269 → 33, 268 | 1342 (1252–1869) | 1280 (1154–2435) | 1591 (1557–2321) | 1391 (1262–1584) | 3003 (2928–3295) | 2771 (2726–2903) |
| devices → device | 155, 514 → 155, 505 | 2763 (2604–5024) | 2623 (2463–2956) | 3001 (2814–3750) | 3110 (2867–4349) | 5634 (5550–5844) | 5129 (4949–6524) |
| device → tickets | 53, 168 → 52, 164 | 1283 (916–1729) | 947 (804–1169) | 1131 (1055–1490) | 975 (848–1266) | 2303 (2231–2460) | 1799 (1798–1873) |
| quote → dashboard | 100, 163 → 98, 157 | 1336 (1217–1774) | 1329 (1184–1384) | 1637 (1460–2901) | 1258 (1158–1386) | 3006 (2812–3293) | 2148 (2098–2416) |

**How much of it is real**

- **Slow line, first page:** the two ranges do not touch for the sign-in, `/settings`, `/tickets`, `/devices` and a quote. The gain is 3 to 10 %. The dashboard (4 %) and a device (8 %) overlap.
- **Slow line, second page:** 8 to 29 % sooner. Five of the seven ranges do not touch. The sign-in and devices → device overlap.
- **10 Mbit/s and a free line:** the middle is better almost everywhere, but nearly all ranges overlap. A device on a free line and devices → device at 10 Mbit/s were a little slower.
- The second page loads almost the same scripts as before. What it gains comes from asking for them all at once.

## 4. The plan

| Step | What | Saves | Risk |
| --- | --- | --- | --- |
| 1 | The page names its whole chain (`namedScripts`) | most of the gain on the second page | low: without it the pages still work |
| 2 | The limit for each page in CI, with the numbers of that state. It comes second because the check also wants every script named | nothing; stops the growth | low |
| 3 | The frame as fixed scripts (`frameScripts`), then the limits down to the new numbers | 237 scripts and 63 to 75 kB on each of the six measured pages with a frame | middle, see below |
| 4 | Together with the change of the texts, or directly after it: cut `frame` in two, what only the frame uses and what pages use too | a line in the sidebar should rename a few files instead of 385 (guess, not built) | low |
| 5 | The large scripts of single pages: `DeviceDetailPage`, `RichTextEditor`, `TicketsPage` | up to several hundred kB raw that do not run at first (the part that can be loaded later is a guess) | middle |

The texts are the largest lever by far: 728 kB, which is 68 % of `/settings` and 39 % of a device. On 1.6 Mbit/s, 728 kB alone are about 3.6 seconds (calculated, not measured). That task is somebody else's, and it should go before step 3. With it, steps 3 and 4 are worth measuring again.

If only one thing is taken from this trial, take steps 1 and 2.

**The guard.** `node page-scripts/count.mjs --check` in `e2e-tests` reads the built files, needs no browser and takes seconds. It fails when a page loads more scripts or more kB than `limits.json` allows, when a page does not name a script it needs, and when a limit is higher than it has to be, so that the numbers only go down. Two more guards stand in the build itself: it stops when it cannot read an island of a page, and when two fixed scripts import each other.

**Risk**

- **Modules run earlier on pages without a frame.** A shared script runs all its modules. The `authStore` now runs on `/quick` and `/verify/[token]`, the `orgStore` on six pages without a frame, `samePageHistory` and `navigation` on five. By reading, they only look at stored values and add listeners; none asks the API when it is imported. `/automations` loads no `authStore`, which I checked, but no test holds that.
- **Order of modules.** rolldown's own types recommend `strictExecutionOrder` when groups are set by hand. It is not switched on. No page showed an error in 318 timed visits or in `narrow-windows`.
- **React error #424** (React drew a page again in the browser) appeared once, on `/settings`, in the variant with small parts joined, which was dropped. It never appeared in the 210 visits before and after.
- **Builds with the address for error reports** (`PUBLIC_SENTRY_DSN_WEB`) were not made. That part adds a script of its own.

## Deviations

- The build plugins are in `L/layouts/` and not in `packages/shared/*.mjs`. The Compose files for development mount those one by one, and they are not mine.
- **Two heavy commands ran at once, once.** `pre-pr.py --help` prints no help but starts the whole check, and the web tests ran beside it. Nothing was measured at that time.
- The first run of `where.ts` gave wrong splits of the time: small frames inside a page also record a start, and the tool counted from the last of them. It was repaired and run again. Only the second run is used here.
- An earlier round of the five runs was thrown away, because an older measurement was still running beside it.
- The line is simulated by a small server with HTTP/2: one queue for all connections, no slow start, no lost packets. The browser's own throttling switches the cache off together with the made-up API.
- The five runs were made before one last change of the build file (how it names its own folder). The build after it has exactly the same file names, so the same content.
- `ways`, `where` and the cache builds are one machine and one evening. Only before and after have five runs.

## Checks

| Check | Result |
| --- | --- |
| Web tests that read the source from disk, and the whole folder `L/layouts` | 255 files of 3,896 ran: 254 passed, 1 failed on a line of mine (`no-unreachable-files.test.ts`). After the repair that file passes, 18 of 18, and `L/layouts` again, 10 files with 107 tests |
| `npx astro check` in `apps/web` | 7,472 files, 0 errors. Three errors before, all in my tests |
| `limits.test.ts` in `page-scripts` | 5 of 5. `e2e-tests/vitest.config.ts` does not find it yet, see "Lines for files of others" |
| `tsc -p e2e-tests/page-scripts` | no error |
| `narrow-windows`, English | 146 of 146 passed |
| `narrow-windows`, German | 279 passed, 5 left out (they are for English only) |
| `count.mjs --check` on the last build | no fault, every script of the seven pages is named |
| CSP guard in a real browser | no violation in 4 loads and 2 changes of page. It ran from a copy that names the browser of this machine |
| `composeConfigImportMounts` and `composeBindMounts` in `apps/api` | 2 files, 27 tests passed |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| One reviewer subagent, one round | its findings are fixed; what stays is under "Risk" |

Not run: the other 3,641 web test files, `packages/shared`, API and integration tests. No route, service or shared package was changed.

## Seen red

- The walk through the modules, when it takes a file that only passes others on as a whole.
- The group of the frame, when it is taken out, and the group `alone`, when it is taken out.
- The router in the same script as React: it would run on `/404` and `/automations`, which leave it out on purpose. The reviewer found this.
- A layout without `<NamedScripts />`.
- The guard against circles, on two real builds.
- `count.mjs --check`, with one script that the page does not name.
- `no-unreachable-files.test.ts`, on my own build file, and `astro check`, on three comments of mine that were not needed.

## To look at in a browser

1. Open `/settings` in a normal build with the network panel: about 31 scripts, all asked for at once, none of them twice. Data: any signed-in person.
2. Go from `/settings` to `/tickets`, to a quote and back with the back button. The frame stays, nothing flashes, the console is empty. Data: one ticket and one quote.
3. Sign in with a wrong password, then with the right one. Data: one account with a second factor.
4. Open `/404` and `/automations`. Both load without the router and work as before. Data: none.
5. Open `/verify/[token]` and `/quick`, signed in and signed out. Nobody is sent to another page. Data: one valid and one expired link.
6. Set the language to German and load `/settings` and a device anew. No text stays English, and no error #418 or #424 in the console. Data: a person with German.
7. Open a page, put a new build on the server, then follow a link. Data: two builds that differ in `Sidebar.tsx`.
8. The same pages in Safari and Firefox. Only Chromium was measured.
9. A build with the address for error reports: the first page loads, and a test error arrives. Data: a test address.

## Decisions for the owner

1. **Is a gain of this size worth step 3?** Recommendation: take steps 1 and 2 now, and step 3 after the change of the texts, with a new measurement. The count falls a lot, the time a little, and step 3 brings nearly all of the risk.
2. **May `/verify/[token]` load 82 kB more and `/automations` 59 kB more?** Recommendation: yes for the trial. Before a release, give these two a closer look, because people open them from a mail on a phone.
3. **`strictExecutionOrder`?** Recommendation: measure it in step 3 before it is merged. It makes the order certain and adds some code (how much was not measured).
4. **Should the limits count kB as well as scripts?** Recommendation: yes. kB moved the time more than the count did.

## Lines for files of others

`.github/workflows/ci.yml`, in the job that builds the web application, directly after "Install e2e dependencies":

```yaml
      # The scripts of each page may only get fewer. Reads the build above, needs no browser.
      - name: Scripts of each page
        working-directory: e2e-tests
        run: node page-scripts/count.mjs --check
```

`e2e-tests/vitest.config.ts`, line 11:

```ts
    include: ['live-signup/**/*.test.ts', 'ui-audit/**/*.test.ts', 'page-scripts/**/*.test.ts', '*.test.ts'],
```

`docs/agents/testing.md`, after the point "No page wider than a phone":

```markdown
- **Scripts of each page**: `node page-scripts/count.mjs --check` in `e2e-tests` counts what seven pages of the built web application load and compares it with `page-scripts/limits.json`, which may only go down. `time.ts` measures the time until a page is usable, `where.ts` says what it was spent on.
```

`L/lib/i18n/index.ts`, only if somebody wants `client:visible` later: `hasPendingIslands` has to know such islands first. No line is proposed, because the file is being changed.

Product documentation (`D/`): nothing to change.

## Release note

None. This is a trial. If step 3 is merged later: "Pages load far fewer files and open a little sooner on slow connections."

## Pull request text

**perf(web): each page names its scripts, and the frame is a few fixed ones**

Refs #14905

A page with a frame loaded at least 266 scripts, most of them under 2 kB. The browser learned about them step by step, because each script names the next ones.

- `frameScripts` puts what every page with a frame needs into a few fixed scripts. What the sign-in and the other pages without a frame need stays apart, so that they do not load the whole frame.
- `namedScripts` writes the whole chain of a page into its head, so that the browser asks for all of it at once.
- `e2e-tests/page-scripts` counts the scripts of seven pages and measures the time until they are usable. `count.mjs --check` fails when a page loads more than its limit.

`/settings` goes from 268 to 31 scripts and a device from 558 to 321. On 1.6 Mbit/s with 150 ms the first page is usable 3 to 10 % sooner and the second one 8 to 29 % sooner (the middle of five runs, CPU 4 times slower). On a faster line the gain is within the spread.

A changed line in the frame now gives a new name to 385 scripts instead of 7. Today a changed English text does that too, and most releases have one.

Tested: unit tests of both plugins, the web tests that read the source, `astro check`, `narrow-windows` in English and German, `pnpm pre-pr`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
