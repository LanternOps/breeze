# Devices, policies and findings after the third walk

Branch `fix/device-parts-after-the-third-walk`, cut from `fix/shared-parts-joined-59`. No pull request is open. Only `apps/web` changed: no API file, no migration, nothing about who may do what.

| Point | State | What it does now |
|---|---|---|
| 1. Manual asset: devices of other sites | fixed now | The choice offers only devices of the asset's own site. Placeholder "Search" |
| 2. Queued actions of a device | fixed now | (a) Focus goes to the next Cancel button, else the heading, (b) the expiry wraps on a phone, (c) the activities say "Run script" |
| 3. Episodes of a monitor | fixed now | Fixed columns, headings in 8 languages, date and time; one below the other at 360 px |
| 4. Buttons that do nothing for a reader | fixed now | "Add automation", its bin and "Add recipient" look switched off |
| 5. Parts that touch | fixed now | All four places have room |
| 6. English in the Management tab | fixed now | One sentence with plural forms in 8 languages |
| 7. Columns of the devices list | fixed now | Every column has a word in 8 languages, held by a test |
| 8. The mark above the chat | fixed now | It carries the title of the page |

All eight points still stood in the state the branch starts from.

## Deviations

- **Files beyond those named in the points.** Each was needed for its point:
  - `devices/ManualAssetModal.tsx` (1): hands the site to the picker.
  - `devices/activityTitle.ts` (2c): the words of the activities are made there.
  - `devices/list/deviceColumns.tsx` (7): the label is now required, so a column without words no longer compiles.
  - `lib/i18n/translationCoverage.test.ts` (7): one more word equal to English in Turkish `devices.json`, 98 to 99.
- **Point 1: the saved site counts.** If somebody changes the site in the open form and has not saved, the picker still offers devices of the saved site, because the server compares with that one. The text for no match said "in this organization", which was no longer true; it now says "at this asset's site" in 8 languages.
- **Point 2a: Cancel is `aria-disabled` while it runs, not `disabled`.** `disabled` takes the focus away in a browser. A second click still sends nothing. When the card disappears with its last row, the focus goes to the content of the page.
- **Point 4: two more buttons of `AutomationTab.tsx`** got the same classes: the button of the empty state, and "Add action" (found in the review).
- **Point 6: the sentence is "4 tools detected · Categories: 3".** One key can only take its plural from one number, so the second number stands behind a colon.
- **Point 7: 23 words, not six.** That many columns had no word. The headings of an exported CSV stay English, as documented.
- **Point 8 is two commits.** The first passed its test, but the browser still said "Findings": the German texts arrived after the figures. The second writes the mark again when the title changes.
- **More than one commit for points 2, 3, 4 and 8.** The follow-ups came from the browser and the review, and the first commits were already pushed. One last commit gives three tests their types.

## Checks

| Check | Result |
|---|---|
| Web tests: each changed folder, the language tests, and every web test that reads the source from disk | 1157 of 3790 files ran, all passed (20385 tests, 1 todo) |
| `npx astro check` in `apps/web` | first run: 3 errors, all in new tests of this branch (a language had no type). Fixed; the run inside `pnpm pre-pr` on the last commit passed |
| `pnpm pre-pr` | 81 passed, 1 failed: the Go linter needs the `pcap` headers and did not start without them. Run again with them, that step has 0 issues. This branch changes no Go file |
| Production build of the web application | passed |
| Pages no wider than the window (`playwright.narrow-windows.config.ts`) | 142 of 142 passed |

Two fixes from the review were made while the 1157 files ran. Their tests ran again afterwards (7 files, 111 tests, passed), and so did the three files with the corrected types (29 tests, passed).

API, contract and integration tests: none due, no route or service changed.

One reviewer read the finished difference and found four things. Two were right and in my files, and are fixed (a refused Cancel took the focus target of another row; "Add action"). Two are in files of others, see "Lines for files of others".

## What was seen red

- Before the fixes, the new tests of points 1, 2, 3, 6, 7 and 8: 31 failed, 48 passed, in 8 files. They failed on what they are about: no `siteIds` in the scope, the long placeholder, the focus on nothing, "— script", no headings, no word for a column, the label "Findings".
- Point 6 first failed only because its test id did not exist. With the id added to the old sentence, its English and German cases failed on the text.
- Point 8, texts that arrive late: 1 failed, 11 passed.
- Point 2, a refused Cancel beside a second one: 1 failed, 6 passed.
- Points 4 and 5 and point 2b change only classes, and were measured instead.

## Measured before and after

Built app in Chromium on made-up answers, at 360, 768, 1024 and 1280 px, with a computer name of 49 letters and an organization name of 69.

| What | Before | After |
|---|---|---|
| Queued action at 360: cut from the two lines | 173 and 109 px | 0 |
| Queued action at 1024: cut from the two lines | 125 and 61 px | the same, see decision 1 |
| Focus after three Cancels by keyboard | nothing, nothing, nothing | next button, heading, content of the page |
| "Add automation" at 360 | 14 px outside its card | inside |
| Buttons for a reader in the automations | normal pointer, opacity 1 | not-allowed, 0.5 |
| "Add action" and "Add recipient" for a reader | not measured | not-allowed, 0.5 |
| Monitors of a policy, between the two blocks | 0 | 24 px |
| "Source" and its first choice, 768 to 1280 | side by side | label above, 9 px |
| Finding, between the line and the first run | 0 | 8 px |
| Episodes, left edges of the columns | different in each row | the same in each row; stacked at 360 |
| Placeholder of the picker | needs 143 px, has 126 | "Search" fits |
| Management tab in German | "4 Werkzeugs quer erkannt 3 Kategorieies" | "4 Werkzeuge erkannt · Kategorien: 3" |
| Mark above the chat in German | "Findings" | "Erkenntnisse" |

## To look at in a browser

The rows above ran against made-up answers, so these steps need a real stack.

1. **Manual asset.** An organization with two sites and a device at each; a manual asset at the first site. Edit the asset, link a device: only the device of the first site is offered, and linking it works.
2. **Queued actions.** A device that is offline with three queued actions. Tab to the second Cancel and press Enter: the focus is on the next Cancel. Cancel the last row: it is on "Queued actions". At 360 px the day of expiry can be read.
3. **Activities.** The same device: the list beside it says "Run script", not "script".
4. **Episodes.** A monitor with three or more episodes on one device, one still open and one without an alert. At 1280 px the columns stand under their headings; at 360 px each value has its label.
5. **A reader.** A person who may read policies and alert channels but not change them. Open the automations of a policy (one with an automation, one without) and an email channel: "Add automation", the bin, "Add action" and "Add recipient" look switched off.
6. **Parts that touch.** The automations of a policy at 360 px; the monitors of a policy that still has old alert rules to convert; "Add package" in the software catalog; a finding whose latest runs cannot be read.
7. **German.** A device with four detected management tools in three categories; the column chooser of the devices list; the mark above the chat on the findings page after a full reload.

## Decisions for the owner

1. **The expiry of a queued action is still cut at 1024 px**, where the activities stand beside the card. `sm:truncate` was decided, so it stayed. Recommendation: let it wrap at every width (drop the truncation).
2. **The words of point 7 and the episode headings** were not read by a native speaker. Recommendation: merge, and let the usual language review read them.

3. **In German, the column "Hardware" of the devices list is called "Geräte".** The word was there before (`hardwareHealth.hardware`) and is no part of point 7, so it stayed. Recommendation: change it to "Hardware".

## Lines for files of others

**`apps/api/src/services/deviceEventFeed.ts`: the search of the activities.** The list now says "Queued a command — Run script", but the search compares with the stored code. "script" still finds the row; "Run script", or "Skript ausführen" in German, does not. The page already sends `agent.command.<type>` for the names that match, so in `namedActionConditions`, before `return conditions;`:

```ts
  // The list names a queued command by its type, which stands in the resource name.
  const queuedTypes = searchActions
    .filter((code) => code.startsWith('agent.command.') && code !== ALL_QUEUED_COMMANDS)
    .map((code) => code.slice('agent.command.'.length));
  if (queuedTypes.length > 0) {
    conditions.push(and(eq(auditLogs.resourceType, 'device_command'), inArray(auditLogs.resourceName, queuedTypes))!);
  }
```

`inArray` has to be added to the import from `drizzle-orm`. Not tried. Recommendation: put it in with its own test, soon after this branch.

**`apps/web/src/components/shared/Drawer.tsx`: the title.** At 360 px a computer name of 49 letters runs under the close button. Not tried:

```diff
-            className="min-w-0 text-base font-semibold focus:outline-hidden"
+            className="min-w-0 break-words text-base font-semibold focus:outline-hidden"
```

**`packages/shared/src/constants/deviceListColumns.ts`: the comment.** The chooser no longer uses these labels:

```diff
- * The column labels: the Column chooser's, and the CSV header text (stable
- * English, not the translated table headers, so a file diffs and scripts the
- * same in every locale).
+ * The CSV header text: stable English, not the translated words of the table
+ * and the Column chooser, so a file diffs and scripts the same in every locale.
```

**`apps/docs/src/content/docs/features/devices.mdx`, about line 117:**

```diff
- Headers use the English column names from the **Columns** chooser, timestamps
+ Headers are always the English column names, whatever your language, timestamps
```

## Release note

- **Devices:** linking a manual asset offers only devices at the asset's site. Cancelling a queued action with the keyboard keeps your place, and the activities name queued commands in words. Every column of the devices list, and the line about detected management tools, is now in your language.
- **Monitors:** the episodes of a monitor have column headings and show the date and time.
- **Policies, alert channels, software and findings:** buttons you may not use look switched off, and parts that touched or stuck out on a phone have room.

## Pull request text

fix(web): devices, policies and findings after the third walk

Refs #14905

Eight small faults that a walk in a real browser found.

- **Manual asset:** the choice of a device to link offers only devices at the asset's saved site. Before, it offered others and the server refused them.
- **Queued actions:** after Cancel the focus goes to the next row's button, or to the heading. The expiry wraps on a phone. The activities say "Run script" instead of `script`.
- **Monitor episodes:** fixed columns with headings, date and time in place of "1 day ago", one below the other on a phone.
- **Read-only:** "Add automation", its bin, "Add action" and "Add recipient" look switched off when they are.
- **Spacing:** the automations header, the conversion blocks of the monitors, "Source" in "Add package", and the runs of a finding.
- **Languages:** the line about detected management tools is one sentence with plural forms. Every column of the devices list has a word in all 8 languages, and a test holds that. The findings page names itself in the page's language above the chat.

**Tests:** new tests for the picker's scope, the focus after Cancel, the names in the activities, the episodes, the tools sentence, the columns and the findings page, each seen failing first. Changes that are only classes were measured in Chromium at 360, 768, 1024 and 1280 px.

No change to the API, the database or permissions.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDVRx1n8GHg9jtFjGN
