# Networks, DNS and the File Browser after the second walk

Branch `fix/networks-and-remote-after-the-walk`, from `origin/fix/shared-parts-joined-55`. No pull request is open.

| Point | State | What changed |
|---|---|---|
| 1. File Browser on a phone | fixed now | The head and the trash wrap, and no button gets narrower than its words. |
| 2. File Browser in the light theme | fixed now | The pressed Trash and Activity buttons, the menu of a file and the panel of activities use the theme tokens. |
| 3. Scheduled Tasks with a task open | fixed now | The list goes by its own width. It leaves out triggers, next run and last run first, then the last result, then (from 768 px on) the status. The details show all of them. |
| 4. Settings of a network device | fixed now, in part (see deviations) | X in the head, named `common:actions.close`, reached with Tab, closes as Escape does. There is no question about unsaved values in this window today. |
| 5. Network map on a phone | fixed now | The buttons of the head wrap. |
| 6. DNS integrations on a phone | fixed now | The actions are fixed only from 640 px on; the last sync has a least width. |
| 7. New DNS policy | fixed now | Starts on Integration while none is chosen. Nobody who pressed a key or a field since the window opened is moved. |
| 8. Colours of the device types | fixed now | All 14 types are at least 4.5 in both themes, and so are the three approval colours in the same file. |
| 9. Baselines and the id of a site | fixed now | "Unknown site" in the list and in the export, without a link. |
| 10. Words after a topology template | fixed now | Seven states in 8 languages; an unknown state is shown as it came. |
| 11. Topology configuration | fixed now | Fields and buttons at 14 px. |

All points still stood in the state I started from.

## Deviations

- **Point 4:** the brief asks for the same question about unsaved values as Cancel and Escape. Neither asks one: Escape closes at once and Cancel puts the stored values back. The X does what Escape does. A question would need changes in `SettingsSectionShell.tsx`, `IdentitySection.tsx` and `MonitoringSection.tsx`, which are not in the list of files. See decision 1.
- **Point 4:** the first focus of the window is now on the X, as in other windows that have it in the head.
- **Point 8:** the light theme was below 4.5 as well for most types (4.0 to 4.3), so the light text went one step darker. The approval colours stand in the same file and beside the type; they were at 2.5 to 4.2 and are corrected too.
- **Point 9:** no new key. `common:filters.value.unknownSite` has the words in all 8 languages.
- **Point 10:** the answer was checked against a fixed list of states, so an unknown one was refused before it could be shown. The page now accepts any text as a state.
- **Point 2:** the icons of the activities are neutral now, and red for delete and purge (DESIGN.md: a status colour means a state).

## Checks

- **Web tests:** the folders that were changed and every web test that reads the source from disk: 815 files of 3,776 ran; 813 passed, 2 failed; 15,114 tests passed, 2 failed, 1 todo. The two fail in the same way, alone, on the commit I started from, and touch none of the changed files:
  - `backup/backupTexts.test.tsx`, "keeps every tab in the strip and brings the one a link opens into view"
  - `devices/deviceTabFilters.address.test.tsx`, "gives up on a server that never answers, and offers Retry"
- An earlier run of the same files overlapped with one that I had stopped; it is not counted.
- **`npx astro check`:** 7,291 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 80 passed, 0 failed. The first run failed in the Go lint only, because the machine had no `pcap.h`; after `libpcap-dev` was installed it passed.
- **API, contract and integration tests:** not run, because no route or service changed.
- **Review:** one round by one reviewer, 7 findings: 4 fixed (10 twice, 8, 7), 1 is decision 2, 2 are under "Lines for files of others".

## Seen red

Each test was run against the code before its change:

- 1: no `flex-wrap` on the two rows. 2: contrasts of 1.5 to 2.3 in the light theme, and the fixed classes. 3: no container, no change of columns.
- 4: no button "Close". 5: no `flex-wrap`. 6: no `min-w-48`. 7: the focus stayed on the name. 8: 1.8 to 4.3.
- 9: no "Unknown site". 10: "queued" in place of a word, and no result at all for an unknown state. 11: no `text-sm`.
- Not red before, because they hold what must stay so: in 7, the cases in which nobody is moved. The case with a key was seen red with the guard for the keyboard taken out.

## Measured in a browser

Chromium, made-up answers of the API, at 360, 768, 1024 and 1280 px, in English and German, before and after:

| Point | Before | After |
|---|---|---|
| 1 | 360 px: "Upload" to 786 px with a long device name, "Empty Trash" to 391, its refresh to 419 | nothing outside the card at any width; each label on one line |
| 3 | 1280 px: dates in 5 lines, table 37 px wider than its box; 768 px: 327 px wider | no sideways scrolling at 768, 1024 and 1280 px |
| 5 | 360 px: "Done editing" from 316 to 410 px | inside the card |
| 6 | 360 px: the actions over the last sync, its error in 7 lines | the table scrolls sideways in its box; the error in 4 lines |
| 11 | fields and buttons 16 px | 14 px, as the text |

Colours were computed from the theme tokens in both themes, not read from a screen. The X of point 4 stands inside the window at all four widths.

## To look at in a browser

1. Remote > Files of a device with an entry in the trash, dark theme: open the menu of a file, and the activities after a copy and a failed delete.
2. Remote tools > Scheduled Tasks of a Windows device with several tasks, 1920 px: open a task; all columns are there.
3. The same at 360 px: open and close a task; the page leads to the details and back.
4. A network device > Settings, with and without the right to change devices: reach the X with Tab, close with Enter, and the focus returns to what opened the window.
5. DNS Security > Policies > New policy, with two integrations: the focus is on Integration. With one: on the name.
6. Network Discovery > Assets, one device of each type, dark theme: open each and read the type and the approval.
7. Network Discovery > Baselines as a person who may see only some sites.
8. Topology > Configuration in German: apply a template to two sites and read the result.

## Decisions for the owner

1. **Should the settings of a network device ask before unsaved values are lost?** Recommended: yes, with `useDiscardGuard` for Escape, the X, a press beside the window and a change of section.
2. **Baselines while the sites are still read, or when that read failed:** they say "Unknown site" then as well. Recommended: accept it. To tell the cases apart the page would have to pass on whether the sites were read.

## Lines for files of others

- `apps/web/src/components/discovery/DiscoveryPage.tsx`, about 100: a message shows the raw id of a site too. `input.siteName ?? input.siteId` becomes `input.siteName ?? t('common:filters.value.unknownSite')`.
- `apps/web/src/components/remote/FileManager.tsx`, for whoever changes it next (left out to keep the lines few): the "Delete" button in the head, about 1084, is at 2.7 in the light theme. `border-red-600/30 … text-red-400 hover:bg-red-600/10` becomes `border-destructive/30 … text-destructive-ink hover:bg-destructive/10`. The texts of a failed or unverified transfer, about 1542 to 1545: `text-amber-500` becomes `text-warning-ink`, `text-red-500` becomes `text-destructive-ink`.
- Seen in passing at 360 px in German, not changed: the line about the disk cleanup in the File Browser overlaps its button, and the two template lists of the topology configuration are 27 px wider than their panel (they were wider before).
- Documentation: nothing to change. `features/dns-security.mdx` already names Integration first.

## Release note

On a phone, the buttons of the File Browser and of the network map no longer run off the screen, and the DNS integrations can be read. The File Browser follows the light theme. The list of scheduled tasks fits beside an open task. The settings of a network device have a close button. A new DNS policy starts on the integration. Device types can be read in the dark theme, baselines no longer show the id of a site, and the result of a topology template is in your language.

## Pull request text

**fix(web): networks, DNS and the File Browser after the second walk**

Refs #14905

Eleven corrections from a walk through the running product.

- **Phone (360 px):** the buttons of the File Browser, its trash and the network map wrap. In the DNS integrations the actions no longer cover the last sync.
- **Scheduled tasks:** beside an open task the list goes by its own width and leaves out first what the details show as well.
- **Themes:** the File Browser uses the theme tokens. The colours of device types and approvals are at least 4.5:1 in both themes.
- **Network device settings:** a close button that closes as Escape does.
- **New DNS policy:** starts on Integration while none is chosen, and moves nobody who has begun.
- **Words:** baselines say "Unknown site" in place of an id, and the states of a topology template are translated in all 8 languages.
- **Topology configuration:** fields and buttons are as large as the text around them.

Layouts were measured at 360, 768, 1024 and 1280 px in English and German; contrast is tested against the theme tokens. No API change and no migration.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFq7gHokx813hKLX6L
