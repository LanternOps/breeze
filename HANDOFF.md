# Status colours that can be read in both themes, and long words that stay inside

Branch: `fix/status-colours-and-long-words`, from `origin/fix/shared-parts-joined-36`. No pull request opened. `W/` is `apps/web/src/components/`.

| Point | Result |
|---|---|
| 1. Raw colours for a state | **fixed now** |
| 2. `NOT_CLEAN_YET` and the sentence in `DESIGN.md` | **fixed now** (three files taken out; four more files are measured) |
| 3. The sentence of a failed load in the device header | **fixed now** |
| 4. Rows of the device information below `sm` | **fixed now** |
| 5. One long word in deliverables and key dates | **fixed now** |
| 6. A long filter chip | **fixed now** |
| 7. Cards of `ResponsiveTable` | **fixed now** in the shared part; five title cells of other files still need a line (below) |
| 8. Terminal header, details of a scheduled task | **fixed now** |

## Deviations

1. **Categories are neutral.** `chipTones.ts` says that a category is not a state. So the category and source chips of the event log, the type chip of the change history and the source of a device role are neutral now, as is the counter in the title of the change history (4.23:1 before). Before they had up to 15 hues. The word is still there, and the icon where there was one. `getDeviceRoleSourceColor` had no meaning left and is gone.
2. **"Low" is sky, not blue**, in the alert severities: `SEVERITY_CHIP` has it so. Its dot follows.
3. **"Modified" in the change history stays in the warning tone**, as it was amber. The dots of the event log use the tokens.
4. **Point 3: `truncate` is on the sentence inside `load-failed`, not on the whole element.** On the whole element it would cut off Retry. When there are other facts, the element also leaves room for "N more": without that the page was still 87 px too wide.
5. **Point 6:** the chip of a field that the list does not know is cut in the same way.
6. **Point 7: the title of a card is drawn by each user, or by `ListCards.tsx`**, so the class is on the card itself and is inherited. In the browser that broke badges and numbers beside a long name. So `.rounded-full` and `.tabular-nums` in a card keep the normal rule, as does the row of actions, and a label takes at most 3/5 of its line and then wraps.
7. **Point 8: `EventViewer.tsx` does not scroll any more, it opens a drawer.** The scheduled tasks use `scrollWithinNearest`, only when the details are below the list, and only for a press on a task, not for a late answer. On a phone the panel is at least 70vh high, so that it reaches the top while the task is still read.
8. **Tests outside "Yours":** `DeviceAlertHistory.actions.test.tsx` named the old classes of `alertConfig.ts`; four class names follow.
9. **One commit for each point**, and one more after the review. The entries of `NOT_CLEAN_YET` left with point 1, because the list is exact and the test would be red between the two commits.

## Checks

- **Web tests, first run:** 1360 of 3626 files (the folders of every changed file, `dashboard`, `lib`, and the 227 files that read the source from disk or measure contrast). 1359 passed, 1 failed: the counter chip named below, now fixed.
- **Web tests on the final code:** 802 of 3626 files (`devices`, `shared` and the 227 files again): 802 passed, 14512 tests. The other folders of the first run were not run again; the last commit changes four files in `devices` and `shared`.
- **`pnpm pre-pr`** on the final code: 78 passed, 0 failed, 0 skipped, with the type check of the web app.
- **`npx astro check`:** 7134 files, 0 errors, 0 warnings. It ran before the last commit.
- **API, contract and integration tests:** not run, because no route, service, table or language file changed.
- **Review:** one reviewer, one round, no blocker. Four findings: two fixed (room for "N more" in Turkish, the reason in the tooltip of a refused chip), two are in files of others (below). Not taken: the tooltip of a locked preset says the full text, as the brief asks, and the meaning of the lock only on the icon.

## Seen red first

- Contrast, worst of both themes: alert "acknowledged" 1.84, "resolved" 2.90, "active" 4.01, severity "high" 4.20 and "medium" 4.13; run status 1.84 to 4.23; detected product 1.85 to 1.97. All are at least 4.5 now.
- `deviceColours.test.ts` with the three files taken out of the list.
- The new list of measured files found one more chip after the change: the counter of the change history, 4.23. It is right now.
- 12 tests of points 4 to 8 and 2 of point 3, each because the class, the title or the scroll was missing.

## Measured in Chromium

The real components in the frame of the page, with made-up data, at 360, 768 and 1280 px, in English and German. Width by which the page was too wide:

| Case | Before | After |
|---|---|---|
| Header with a failed load and three facts, German, 360 | 87 px | 0 |
| Device information, long value, 360 / 768 | 712 / 312 px | 0 |
| Device information, both editors open, 360 | 190 px | 0 |
| Deliverables, long name, 360 | 424 px | 0 |
| Key dates, long address in the notes, 360 / 768 | 436 / 36 px | 0 |
| Filter chips, 360 | 368 px, remove button outside | 0, button visible |
| Cards, 360 / 768 | 549 / 149 px | 0 |
| Terminal header, long device name, 360 and 768 | buttons outside | inside |
| Terminal header, connected, with the byte counters and Disconnect, 360 | not measured | inside |
| Details of a task, 360 | start at 786 of 800 px | at the top of the pane |

At 1280 px nothing was too wide, before or after. The cards were measured with one built sample of each kind of value (name, badge, number, date, date with a badge, a row of all three), and the 22 users were read, not each opened. One built case still breaks: a name, a long badge and a date in one line that cannot wrap. I found no such cell, but did not read every list.

## To look at in a browser

1. Alerts list and an alert's drawer, light and dark: one alert of each severity and of each status. "Low" is sky, its dot too.
2. A device, History of changes and event log, light and dark: entries with the results success, failure, denied and dispatched, and one added, one removed and one modified item. Categories are grey.
3. A device, boot performance, light and dark: start programs with an impact below 20, from 20 to 60 and above 60, one of them off.
4. Script runs and the details of a run, light and dark: one run of each status.
5. A device on a phone in German and in Turkish, with the warranty request answered by a 500: the sentence is cut, Retry and "N more" are visible.
6. A device's details on a phone: a display name and a custom field with one long word; open both editors.
7. An organization on a phone: a deliverable with a long name, and a key date with a long address in its notes.
8. A list on a phone with a long preset (missing update) and with a long search value as filter: the cross stays visible.
9. On a phone, patches, threats, vulnerabilities, autopay and known guests, each with one very long name: names break, badges and numbers do not.
10. Remote tools on a phone, on a Windows device with more than ten scheduled tasks: press a task, then close it, then press the same one again. In the terminal: connect, and turn the phone.

## Decisions for the owner

1. **Should the event log keep a colour for each category?** I recommend no: the rule of the shared tones says neutral, and the results stand out more now.
2. **Should "modified" in the change history be neutral or blue?** It is no warning. I recommend blue (`CHIP_TONE.info`), and left it as it was.
3. **Five title cells of other lists** (below): I recommend to take them in the next pass over those folders.

## Lines for files of others

- A card title with `break-words` in a flex row does not shrink. Replace `break-words` by `[overflow-wrap:anywhere]` in: `W/psa/PsaConnectionList.tsx` (212), `W/settings/ApiKeyList.tsx` (202), `W/settings/CatalogItemsTab.tsx` (108), `W/sensitiveData/policyColumns.tsx` (70), `W/peripherals/peripheralPolicyColumns.tsx` (48). Found by reading, not measured.
- `W/alerts/AlertVerdictBadge.tsx` (56 and 57): the comment "Matches the file's severityConfig convention (alertConfig.ts): …" is no longer true. Take it out; its own colours can move to `CHIP_TONE` later.
- `W/alerts/AlertGroupMember.tsx` (15), the fallback: `?? CHIP_TONE.neutral` in place of `?? 'bg-muted text-muted-foreground border-border'` (4.23:1 in the light theme).
- `W/scripts/scriptRunColumns.tsx`, the fallback of `RunStatus`: the same replacement.
- `docs/superpowers/specs/devices/2026-10-15-device-form-factor-spec.md` (326) names `getDeviceRoleSourceColor`, which is gone: `CHIP_TONE.neutral`.
- Documentation (`D/`): nothing to change; no page names these colours as far as I searched.

## Release note

Status marks on devices, alerts and script runs can be read in the light and the dark theme. Long names, notes and filters no longer push a page sideways on a phone, and a scheduled task opens its details in view.

## Pull request text

**fix(web): readable status colours in both themes, and long words that stay inside**

Status marks used fixed palette colours, and some were hard to read in one of the two themes (down to 1.8:1). They now use the shared tones of `chipTones.ts`, at 4.5:1 or more in both themes. Categories, which are not states, are neutral.

Long words and long texts no longer push a page sideways on a phone:

- the sentence of a failed load in the device header is cut, with its full text as tooltip, and Retry stays visible;
- the rows of the device information wrap;
- names of deliverables, notes of key dates, filter chips and the cards of a table keep to their width; badges and numbers stay whole;
- the header of the remote terminal wraps.

On a phone, a press on a scheduled task brings its details into view.

`deviceColours.test.ts` loses three files from its list of files with raw colours, and `DESIGN.md` names the test.

**Checks:** contrast measured against the theme tokens in both themes; widths measured in Chromium at 360, 768 and 1280 px in English and German.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuJMozuDzEXVAuLDg8
