# Handoff: the device record on a phone and in dark mode

Branch `fix/small-windows-device-record`, from `origin/fix/shared-parts-joined-31`. No pull request is open.

| Point | Result | Before → after |
|---|---|---|
| 9, record too wide on a phone | **fixed now** | 360 px, long names: 606 → 360 px wide. One rest in German (430), in a file of others |
| 11, Disk Cleanup and Backup cut off | **fixed now** | Disk Cleanup 360: 1248 → 360; 768: 1256 → 704; 1280 at 200 %: 1248 → 640. Backup 360: 868 → 360. Each cut path has a `title` |
| 7, marks unreadable in dark mode | **fixed now** in the files I may change, with a guard; **left** in the others | lowest 1.09 → 4.76 |
| 15, pale marks in light mode | **fixed now** in `DeviceInfoTab`, `deviceRowBadges`, `RebootScheduledBadge`, `DeviceQueuedActions`; **left** in `deviceColumnCells` and `alertConfig` (others work there) | lowest 2.00 → 4.86 |
| 21, "Reattach" | **fixed now** | dark 3.72 → 5.18 |
| 21, "Reinstalled on" | **left**: the words are drawn in `ReinstalledBadge.tsx`, which is not on my list. One line, below | 4.11 in dark mode today |

No text is new, so no language file changed. No route, service or migration changed.

## Numbers

Measured in headless Chromium. **Every answer of the API was made up**: device, organization, sites, snapshot, backup, playbook runs, peripherals, IP history, event log, alerts. Width is that of the scrolling `main` element: content / room.

**Width** (75 views, before and after with the same answers)

| View | Before | After |
|---|---|---|
| 360, long names: Overview, Details, Management, Peripherals, IP history, Playbooks, Event log | 606 / 360 | 360 / 360 |
| 360, long names, device of another organization | 606 / 360 | 360 / 360 |
| 360, Disk Cleanup, long names | 1248 / 360 | 360 / 360 |
| 360, Backup, long and short names | 868 / 360 | 360 / 360 |
| 768, Disk Cleanup, long and short names | 1256 / 704 | 704 / 704 |
| 1280 at 200 %, Disk Cleanup, long and short names | 1248 / 640 | 640 / 640 |
| 360, German, Overview, long names | 606 / 360 | 430 / 360 |
| 360, German, Disk Cleanup, short names | 1248 / 360 | 430 / 360 |
| all other views | fit | fit |

73 of 75 fit now. The two German ones are held open by the line "could not be read" in `DeviceHeaderFacts.tsx`.

**Height**

| View | Header | Whole page |
|---|---|---|
| 1280, short names, every tab | 288 → 288 | the same on every tab |
| 1280, long names | 334 → 334 | the same, except Details 2922 → 2942 (a long display name takes a second line) |
| 360, long names, Overview | 684 → 764 | 2448 → 2548 |
| 360, long names, Disk Cleanup | 684 → 764 | 3851 → 4027 |
| 360, short names, Overview | 536 → 536 | 2280 → 2280 |
| 360, Playbooks, all runs open | 684 → 764 | 4581 → 5521 |

The header grows at 360 because the long words now break instead of running off the screen. A playbook step is 60 px instead of 36 at 360; its name had 0 to 29 px of room before, now 238.

**Contrast** (4.5 needed)

| Mark | Mode | Before | After |
|---|---|---|---|
| Header: Reattach | dark | 3.72 | 5.18 |
| Header: Postponed 2 of 3 | light | 2.00 | 5.64 |
| Header: Restart scheduled | light | 4.23 | 4.86 |
| Overview: Reboot is waiting… | light | 2.07 | 5.85 |
| Overview: the text and "Mark failed" below it | light | 4.39 | 8.03 |
| List: Assist unavailable, Updates withheld, Possible duplicate | light | 2.00 | 5.64 (and 11 → 12 px) |
| Details: Online | light | 3.17 | 5.70 |
| Details: Failing | light | 2.07 | 5.64 |
| Details: star of a required field | light | 2.08 | 6.37 |
| Disk Cleanup: pending / sent / completed / failed | dark | 1.45 / 2.14 / 2.75 / 2.39 | 4.76 / 5.25 / 5.72 / 5.44 |
| IP history: DHCP / VPN / Static | dark | 3.05 / 2.77 / 4.25 | 4.76 |
| IP history: Link-local | dark | 3.06 | 7.54 |
| IP history: Active | light | 2.86 | 5.40 |
| Peripherals: Connected, Allow | light | 3.17 | 5.40 |
| Peripherals: Read only, Alert | light | 2.00 | 5.64 |
| Peripherals: Blocked | light | 4.40 | 5.45 |
| Peripherals: Policy override | dark | 2.05 | 5.41 |
| Management: Scan warnings / its lines | dark | 2.34 / 3.29 | 8.97 |
| Playbooks: Pending / Running / Completed / Failed / Skipped | dark | 2.37 / 3.42 / 3.08 / 3.76 / 2.49 | 5.27 / 6.10 / 6.80 / 6.39 / 5.27 |
| Playbooks: names of the steps | dark | 1.09–1.15 | 13.92 |
| Playbooks: category | dark | 2.02–2.83 | 4.76 |

## Deviations

1. **Kinds are grey now.** DHCP, VPN and Static in IP history and the categories in Playbooks had a colour each. DESIGN.md keeps colour for states, so they are neutral. Link-local stays amber: it tells of a problem.
2. **Quarantined is amber on Details**, as in the header. Details had its own table of states; it now uses the one of the header.
3. **The rows of playbook steps have a 5 % tint**, not 15 %, so that the grey text in them stays readable.
4. **Grey marks were corrected too.** Muted grey on a grey chip gave 4.25.
5. **Details was fixed on a phone too**, though not named in point 11: long host name, long display name.
6. **Playbook steps wrap below 640 px.** Larger text for the tool name would have left no room for the step name.
7. **Largest files and directories have a `title` too**, not only the two paths named.
8. **In the device list the three marks are about 9 px wider**, because 11 px text became 12 px. The height of the rows is the same.
9. The handoff branch was pushed first as an interim state; that commit was then replaced, so that it holds one commit.

## Checks

| Check | Result |
|---|---|
| All tests in `components/devices` and `components/backup`, and every web test that reads source from disk | 730 of 730 files, 14,730 tests passed, 1 todo |
| After the last two small edits: every test that reads source, and the tests of the two edited files | 218 of 218 files, 5,068 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 7,053 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 71 of 72 steps passed. The one that failed is the type check of the API, which was killed for lack of memory. Run alone with a smaller heap it passes (exit 0) |
| API tests | not run: no file under `apps/api` changed |
| Review | one reviewer, one round: six findings, four applied, two are below as lines or decisions |

Two class words in `DeviceQueuedActions.tsx` changed after the type check of the web app in `pre-pr`. Lint of that file, the tests in the second row and the build ran after the change.

## Seen red

- `deviceColours.test.ts` against the old sources: 39 failed, 11 passed. 38 were measured colours (1.50, 1.96, 2.04, 2.06, …), one was the folder guard.
- The same file, when it learned the neutral marks: 8 failed, 23 passed (muted grey on grey). Green after the change.
- The tests for the titles and for the state chip on Details against the old sources: 5 failed, 137 passed (`title` missing; wrong tone for quarantined, offline and an unknown state).
- The test for the texts on the power-hold banner: 1 failed, 23 passed (4.30 to 1).
- Widths and heights have no unit test: jsdom does no layout. They are measured above.

## To look at in a browser

1. **A real phone, portrait, device with a long host name and a long organization name.** Open the record and go through the tabs. Nothing moves sideways.
2. **The same with a device that may replace another one** (data: two devices with the same serial number, so that the banner shows). Breaks the sentence well? Is "Reattach" easy to hit with a finger?
3. **Disk Cleanup** (data: a snapshot with paths of more than 100 characters, and one clean-up run in each state). Look at a phone, at a tablet in portrait and at 1280 with 200 % zoom. Rest the mouse on a path: the whole path shows.
4. **Backup** (data: a device with a local vault and a long path) on a phone.
5. **Playbooks, dark mode** (data: one run with steps that are done, failed, running and skipped). Are five rows at 60 px each fine on a phone?
6. **IP history, dark mode** (data: addresses from DHCP, static, VPN and link-local). Are the grey kinds clear enough?
7. **Device list, light mode, 1280** (data: a device with assist unavailable, updates withheld and a possible duplicate). The next column moves by about 9 px.
8. **Screen reader**: a cut path has a `title`, which not every reader says. The text itself is whole in the page, only its display is cut.

## Decisions for the owner

1. **"View old device" and "Remove old device" in the banner** are at 4.20 (dark) and 4.32 (lowest). The decision for point 21 named only two texts, so I left them. The grey sentence above them has 4.31 in light mode. *Recommendation: yes, `text-primary-ink`, `text-destructive-ink` and `text-foreground/80`, three words in one file.*
2. **Grey kinds** (deviation 1). *Recommendation: keep; the word says it, and colour then means a state.*
3. **The "Yes" switch on Details** has 4.15 in dark mode. It is a control and no mark, so I left it. *Recommendation: `text-primary-ink` with the next change there.*
4. **The guard is exact**: a file that gets clean must leave the list. When branches are joined, the test can be red until the line is out. *Recommendation: keep it, this is how the list gets shorter.*

## Lines for files of others

Numbers are line numbers on `fix/shared-parts-joined-31`. `CHIP_TONE` comes from `components/shared/chipTones.ts`; it brings its own border, so drop a second `border-*` colour next to it. None of these lines was tried in a browser, except the two marked "tried".

**Rule for whoever cleans a file:** if the file stands in `NOT_CLEAN_YET` in `devices/deviceColours.test.ts`, delete its line there in the same commit. The guard is red when a clean file is still listed, and when a file that is not listed gets such a colour.

### `devices/list/deviceColumnCells.tsx`
- `:89` online → `CHIP_TONE.success`
- `:90` offline → `CHIP_TONE.danger`
- `:91` maintenance and `:92` quarantined → `CHIP_TONE.warning`
- `:93` updating → `CHIP_TONE.info`
- `:95` `NEUTRAL_STATUS` → `CHIP_TONE.neutral`
- Shorter: delete the table and use `STATUS_PILL[STATUS_ROLE[status as DeviceStatus] ?? 'neutral']`, as `DeviceInfoTab.tsx` does now. Then header, Details and list share one table.
- `:159` → `CHIP_TONE.warning`
- `:294` → `border-warning/30 bg-warning/15 text-xs text-warning-ink` (the text is 11 px today)
- `:358` `text-destructive` → `text-destructive-ink`, `text-success` → `text-success-ink`
- `:413-415` equal/ahead/behind → `text-success-ink` / `text-primary-ink` on `bg-primary/15` / `text-warning-ink`
- `:543-546` → `CHIP_TONE.danger` / `.warning` / `.info` / `.success`; keep in step with `scoreClass` of `DeviceReliabilityPanel`
- Measured in the list, light: Online 3.17, Maintenance 2.00, Offline 4.40.

### `devices/DeviceEventLogViewer.tsx`
- `:78-134` and `:175-199` categories and sources (blue, teal, violet, amber, …): these are kinds, not states → `CHIP_TONE.neutral`, the icon and the word tell them apart. If the colours must stay, each `text-X-600` needs `text-X-700 dark:text-X-300`.
- `:141` → `CHIP_TONE.success`, `:145` → `CHIP_TONE.danger`, `:149` → `CHIP_TONE.warning`, `:153` → `CHIP_TONE.info`, `:162` → `CHIP_TONE.neutral`; the `dot` lines stay
- `:552` and `:724` `text-red-600` → `text-destructive-ink`
- `:727` has dark twins and can stay

### `devices/DeviceActivityFeed.tsx`
- `:347` `bg-warning/15 text-warning` → `bg-warning/15 text-warning-ink`
- `:348` `bg-primary/10 text-primary` → `bg-primary/15 text-primary-ink`
- `:333` and `:392` colour icons only and can stay

### `devices/DeviceChangeHistoryTab.tsx`
- `:107-121` kinds of change → `CHIP_TONE.neutral`
- `:130` added → `CHIP_TONE.success`, `:132` removed → `CHIP_TONE.danger`, `:135` modified/updated → `CHIP_TONE.warning`, both defaults → `CHIP_TONE.neutral`
- `:182` `text-emerald-600` → `text-success-ink`, `:187` `text-red-600` → `text-destructive-ink`

### `devices/DeviceBootPerformanceTab.tsx`
- `:98` → `CHIP_TONE.neutral`, `:99` → `CHIP_TONE.danger`, `:101` → `CHIP_TONE.warning`, `:102` → `CHIP_TONE.success`
- `:248` → `CHIP_TONE.success`, `:249` → `CHIP_TONE.neutral`
- `:647` success → `border-success/30 bg-success/15 text-success-ink`, error → `border-destructive/30 bg-destructive/15 text-destructive-ink`

### `devices/DevicePatchStatusTab.tsx`
- `:381-384` `APPROVAL_BADGE_CLASS` → approved `CHIP_TONE.success`, pending `CHIP_TONE.warning`, info `CHIP_TONE.info`, muted `CHIP_TONE.neutral`
- `:514`, `:516`, `:518`, `:521` → the same table (`.approved`, `CHIP_TONE.danger`, `.info`, `.pending`), so the colours stand once in this file
- `:560` `text-success` → `text-success-ink`
- `:1813` and `:1974` have no dark twin → `bg-warning/15 text-warning-ink`
- `:1950` and `:2129` colour icons only; `:180-204` and `:841-851` have dark twins

### `devices/filesystem/SystemCleanupPanel.tsx`
- No colour line needed: each has a dark twin.
- `:360`, `:366`, `:368`, `:378`, `:383`, `:391`, `:394`: `text-[10px]` / `text-[11px]` → `text-xs` (12 px is the floor in DESIGN.md)
- `:391` `text-slate-400 dark:text-slate-500` → `text-muted-foreground`

### `devices/DeviceHeaderFacts.tsx` (tried)
- The fact `load-failed`: its `<li>` needs `min-w-0` in place of `shrink-0`, the inner span `min-w-0`, the text span `truncate`. Without this the record is 430 px wide in German at 360 px when a header fact could not be read. Tried in the browser: 360.

### `devices/ReinstalledBadge.tsx`
- `:22` `text-primary` → `text-primary-ink` (dark: 4.11). The brief places "Reinstalled on" in `PossibleReplacementBanner.tsx`; the words are drawn here, and this file was not on my list.

### `lib/postureCategories.ts`
- `:58-62` `STATUS_BADGE`: active → `CHIP_TONE.success`, installed → `CHIP_TONE.info`, unknown → `CHIP_TONE.neutral`. The Management tab still shows Active 2.58, Installed 2.21 and Unknown 2.06 in dark mode because of it. Two fleet pages read the same table.

### `lib/deviceRoles.ts`
- `:84-87` `getDeviceRoleSourceColor`: all four → `CHIP_TONE.neutral` ("Auto-detected" on Details is 2.05 in dark mode)

### `alerts/alertConfig.ts`
- active → `CHIP_TONE.danger`, `:61` acknowledged → `CHIP_TONE.warning`, `:65` resolved → `CHIP_TONE.success`

### `scripts/executionStatus.ts`
- `:25` running → `CHIP_TONE.info`, `:26` and `:29` → `CHIP_TONE.warning`, `:27` → `CHIP_TONE.success`, `:28` → `CHIP_TONE.danger`, pending/queued/cancelled → `CHIP_TONE.neutral`
- `:37`, `:40` `text-warning` → `text-warning-ink`; `:38` → `text-success-ink`; `:39` → `text-destructive-ink`

### `software/`
- `SoftwareCatalog.tsx:168-177` `categoryStyles`: kinds, not states → `CHIP_TONE.neutral` for all
- `DeploymentList.tsx`, status table around `:97`: in progress → `.info`, completed → `.success`, completed with errors → `.warning`, failed → `.danger`, cancelled → `.neutral`
- `DeploymentProgress.tsx`, around `:106-122` and `:170`: pending → `.neutral`, running/downloading/installing/sent → `.info`, completed → `.success`, failed → `.danger`; the amber style at `:160` → `.warning`

### `alerts/NotificationChannelList.tsx`
- the word after the last test: `text-green-600` → `text-success-ink`, `text-red-600` → `text-destructive-ink`; the same for the line with the reason. The icons can stay.

### `remote/ScheduledTasks.tsx`
- `:114` → `CHIP_TONE.success`, `:117` → `CHIP_TONE.warning`
- `:127` → `text-success-ink`, `:129` → `text-warning-ink`, `:131` → `text-primary-ink`, `:140` → `text-destructive-ink`
- `:482` `text-success` → `text-success-ink`; `:864` `text-red-500` → `text-destructive-ink`

### `tickets/TicketFocusHeader.tsx`
- Point 21 was decided for the device record only. I did not check this file.

### `apps/web/DESIGN.md`
- In the paragraph about colour debt: "`components/devices` is held by `devices/deviceColours.test.ts`: a file outside its list may use no raw palette colour for text without a dark twin and no `text-success`, `text-warning` or similar on a tint. The list only gets shorter."

## Release note

The device page now fits on a phone: long host names and long file paths no longer push Disk Cleanup, Backup and the other tabs off the screen. Status marks on the device page are easier to read, in light and in dark mode.

## Pull request text

**fix(web): the device record fits a phone and its marks read in both modes**

## Summary

- On a 360 px phone the device record was up to 606 px wide, and Disk Cleanup 1248 px, because long names and paths held it open. At 200 % zoom Disk Cleanup was cut off too. The header, the banner for a possible replacement, Details, Disk Cleanup and Backup now keep to the width of the screen. A path that is cut shows whole in its `title`, and the steps of a playbook run wrap on a phone.
- Many status marks used colours made for light mode only, or a bright fill as text: the lowest had a contrast of 1.09 to 1, where 4.5 is needed. They now use the shared chip tones. Details uses the same table of states and colours as the header, so a quarantined device is amber in both. Kinds that are no state (DHCP, VPN, the category of a playbook) are neutral, as DESIGN.md asks.
- `devices/deviceColours.test.ts` reads the folder from disk and fails on a new colour for light mode only. Files that still have some stand in a list that can only get shorter.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the look of the device page and of three marks in the device list

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 730 web test files, `astro check`
- [x] Added new tests
- [x] Manual testing: 75 views in headless Chromium at 360, 768, 1024 and 1280 px and at 200 % zoom, light and dark, with made-up data, before and after. With ordinary names the page at 1280 px has the same size as before.

## Checklist

- [x] No secrets, credentials, or personal data included
- [x] Page type: record page. Shared parts: `CHIP_TONE`, `STATUS_PILL`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
