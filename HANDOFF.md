# Tick boxes and date fields in dark mode, long words, pale marks

Branch `fix/small-windows-shared`, from `origin/fix/shared-parts-joined-31`. No pull request is open.

| Point | State | Before → after (measured) |
|---|---|---|
| 8 Form fields light in dark mode | **fixed now** | Empty tick box on `/alerts`, dark: `rgb(255,255,255)` → `rgb(13,16,23)`, edge `rgb(38,42,54)` → `rgb(135,144,161)`. Calendar button black on dark → light. `color-scheme` of the page: `normal` → `dark`. |
| 12 One long word widens the page | **fixed now**, two places left for others' files or my limits | 360 px: patches 441, rings 388, jobs 388, changes 391, topology 439 (German 472), monitors 420, monitoring 388, site details 496, dashboard 396 → all 360. Dashboard at 1280: 1070 → 1024; at 1024: 900 → 768. **Left:** `/software` catalog (573 at 360, 760 at 640, 792 at 768, 824 at 1024; `SoftwareCatalog.tsx` belongs to others) and the title of one deployment (535 at 360, 675 at 640; in `DeploymentProgress.tsx` only colours were mine). Lines for both are below. |
| 17 AI verdict pale, thumbs 16 px | **fixed now** | Light: "61% confidence" 3.04 and "Feedback by …" 2.39 → at least 4.5. Dark: 3.84 and 4.15 → at least 4.5. Text 11 → 12 px. Buttons 16×16 → 24×24, below 640 px 36×36. |
| 7 Status marks unreadable in dark mode | **fixed now** in `executionStatus.ts`, `DeploymentList`, `DeploymentProgress`; the rest left (files of others) | Dark: Running 2.05, Completed 2.39, Failed 2.31, Cancelled 1.40, Pending 1.40 / 2.44, With errors 2.46, Policy-owned 4.11, "No update from the agent" 3.56 → all at least 4.5. |
| 15 Pale status marks in light mode | **fixed now** in `alertConfig.ts` and `executionStatus.ts`; the rest left (files of others) | Light: Acknowledged, Stopping, Timeout 2.00, Resolved, Completed 3.17, Suppressed, Dismissed, Pending, Queued, Cancelled 4.25, Active, Failed 4.40 → all at least 4.5. |

## One test outside my files is red and needs three words

`apps/web/src/components/devices/DeviceAlertHistory.actions.test.tsx:354-356` ("colours the status as the Alerts list does") names the old classes of `alertConfig.ts`. The file is not in my list, so I did not touch it. **CI of this branch stays red until these lines go in:**

```ts
    expect(screen.getByTestId('device-alert-status-a1')).toHaveClass('text-destructive-ink');
    expect(screen.getByTestId('device-alert-status-a2')).toHaveClass('text-warning-ink');
    expect(screen.getByTestId('device-alert-status-a3')).toHaveClass('text-success-ink');
```

## Deviations

- **Locked tick boxes are now grey in both themes, so the light theme changes too.** The brief asks that "disabled" looks right in both; a locked box looked exactly like one that can be changed. Many boxes are locked only while their change is saved, so the grey waits 300 ms and a quick answer does not make them blink.
- **An edge in dark mode needs `!important`.** Many boxes carry `border-border` or `border-muted`, which is about 1.2:1 there and, as a utility, beats any base rule. It applies to empty boxes without focus only.
- **`DataCard` has three parts, not one.** `[overflow-wrap:anywhere]` alone did not reach names with `break-words` (jobs, monitoring: still 388), and it broke a button beside a wide select letter by letter. So names with `break-words` follow the card, and pills and buttons with padding keep whole words.
- **`BuiltInAlertRules.tsx` is unchanged.** `DataCard` covers it. The class in the cell would have let the name break in the desktop table.
- **German, 360 px, `/alerts/monitors`:** "Konfigurationsrichtlinien" now breaks before its last letter. It had no room before either: it ran 7 px over the padding of the card.
- **The banner of a script run keeps a 10 % tint**, not 15 %: its second line is `text-muted-foreground` and would have become paler.
- **Verdict colours:** "Needs human review" was violet and is now the blue of `CHIP_TONE.info`; there is no violet token. The given vote is a filled blue button (before: only a blue icon).
- **`/alerts`:** 7 px lower at 640 px and wider, 30 px higher at 360 px because of the 36 px buttons. At 1280 px the table, which already scrolled sideways (1014 in 974), is 15 px wider. No other measured page changed its height with ordinary names.
- `globals.fieldBackground.test.ts` said that tick boxes stay as they are; it now leaves out the rule for the dark theme.
- A deployment that is "Pending" in the list stays yellow (warning), and grey on the page of the deployment, as before.

## Checks

| Check | Result |
|---|---|
| Web tests | 776 of 3,571 test files ran: 774 passed, 2 failed (13,913 tests passed, 2 failed, 1 todo). They are every test of the changed folders (alerts, dashboard, monitoring, scripts, shared, software, topology, styles), every test that reads the source from disk, and every test that names the old classes or the changed parts. |
| Failed 1 | `DeviceAlertHistory.actions.test.tsx`, because of this change; see above. |
| Failed 2 | `ScriptList.filterBar.test.tsx`, "leaves a question asked meanwhile about other rows open": **already red on the base commit** of this branch, every time. Not touched. |
| `npx astro check` | 7,055 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no route, service or table changed |

**Seen red first** (42 tests, each for the right reason): box background `#fff`, edge 1.18 and 1.25, white ring, no `color-scheme`, locked equal to not locked; 15 and 6 raw palette strings in the deployments and 4.15 for "Policy-owned"; alert marks 1.84 to 4.25; run marks 1.84 to 4.23 and "Running" 1.97; verdict 4.18 and `opacity-75`. For point 12 there is no test: one would only repeat the class, so it is measured.

**Measured** with the built web app in headless Chromium: 15 pages at 360, 640 (that is 1280 at 200 % zoom), 768, 1024 and 1280 px in dark, at 360 and 1280 in light, and in German; each with ordinary names and with one word of 50 letters. 270 page views before and 270 after; after a last small change to `DataCard`, 360 px in English and German once more.
**All API answers were made up**: alerts, verdicts, devices, patches, rings, jobs, network changes, monitors, checks, sites, contacts, software, deployments, script runs, an invoice and a quote. No real server was used.

**Looked at in dark mode, 52 addresses:** dashboard; alerts, new monitor, delivery; devices, device alerts, device event log, device groups; patches, rings; discovery; software, deployments, one deployment; scripts, new script (code editor), script runs; new job; new configuration policy; backup (twice); security, threats; reports, report builder, new report, ad-hoc report; invoices, invoice editor, **invoice preview (paper stays white)**; quote editor, **quote preview (paper stays white)**; contracts; agreement templates; tickets, new ticket; audit; logs; settings, partner settings, email templates, ticketing, roles, users, organizations, profile, API keys, SSO; AI models; sign-in, forgotten password, register. Most lists were empty. The timesheet did not draw with my made-up answer, so it was not seen. The page found no white area other than the paper and the knob of a switch.

**Reviewer:** one round. Taken: blinking of locked boxes, the edge of a locked box, the banner tint, `BuiltInAlertRules`, squeezed buttons in cards, `wrap-break-word`, a wider search in the deployment test. Handed on: the red test above.

## To look at in a browser

1. Dark mode, any real list: tick one row, then some, then all. Data: a list with more than one page.
2. Dark mode, a date field: open the calendar and a select. Their pop-ups are drawn by the browser and cannot be seen headless. Look in Firefox and Safari too.
3. A setting that saves at once (Settings, Partner, inbound email): tick it on a slow line. It turns grey after 300 ms and back.
4. Dark mode, remote access to the web page of a network device, and the help panel: both are embedded pages. A page that names no colours of its own should stay on white. Data: a device with a web page.
5. Dark mode, Settings, Partner, Email templates: open one. Its preview follows the theme, as before; decide whether that is right.
6. `/alerts` on a phone: vote with a finger, then vote the other way. Data: an alert with a verdict.
7. Cards at 360 px in German and French: antivirus columns of the devices, tools of a tool source. Look for a word broken inside.
8. `/scripts/…/executions`, details of a failed and of a stopped run, light and dark.

## Decisions for the owner

1. **Is the grey of a locked tick box wanted in the light theme?** I recommend yes: about 230 boxes can be locked and gave no sign of it. To keep the old look, take out the two `:disabled` rules in `globals.css`.
2. **Should "Needs human review" have a colour of its own?** I recommend to leave it blue.

## Lines for files of others

**Point 12**
- `software/SoftwareCatalog.tsx:973`: `<p className="text-sm font-semibold">` → `<p className="text-sm font-semibold [overflow-wrap:anywhere]">`; the vendor below it: `text-xs text-muted-foreground [overflow-wrap:anywhere]`; the description of the card (`mt-3 text-xs text-muted-foreground line-clamp-2`): add `[overflow-wrap:anywhere]`.
- `software/DeploymentProgress.tsx:449-450`: `<div>` → `<div className="min-w-0">`, and `<h1 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">`.

**Point 7** (import `CHIP_TONE` from `../shared/chipTones`)
- `software/SoftwareCatalog.tsx:169-175`: a category is not a state: every entry of `categoryStyles` and the fallback → `CHIP_TONE.neutral`. If the colours are to stay: `text-*-700` → `text-*-800 dark:text-*-300`.
- `alerts/NotificationChannelList.tsx:380-415`: `text-green-600` → `text-success-ink`, `text-red-600` → `text-destructive-ink` (also the icons and the error text).
- `devices/DeviceEventLogViewer.tsx:78-199`: categories → `CHIP_TONE.neutral`; levels at 141-153: green → `CHIP_TONE.success`, red → `.danger`, yellow → `.warning`, blue → `.info`.
- `devices/DevicePatchStatusTab.tsx:381-384`: `APPROVAL_BADGE_CLASS` → `approved: CHIP_TONE.success, pending: CHIP_TONE.warning, info: CHIP_TONE.info, muted: CHIP_TONE.neutral`; lines 514-521: approved `.success`, declined `.danger`, deferred `.info`, pending `.warning`.
- `remote/ScheduledTasks.tsx:125-140`: `text-green-600` → `text-success-ink`, `text-yellow-600` → `text-warning-ink`, `text-blue-600` → `text-primary-ink`, `text-red-600` → `text-destructive-ink`.
- `devices/DevicePlaybookHistory.tsx:75-79`: pending and skipped `text-muted-foreground` on `bg-muted/50`; running `text-primary-ink` on `bg-primary/15`; completed `text-success-ink` on `bg-success/15`; failed `text-destructive-ink` on `bg-destructive/15`. Lines 83-87: `CHIP_TONE.neutral`.

**Point 15**
- `devices/list/deviceColumnCells.tsx:88-93` and `devices/DeviceInfoTab.tsx:655-658`: online `CHIP_TONE.success`, offline `.danger`, maintenance and quarantined `.warning`, updating `.info`.
- `devices/list/deviceRowBadges.tsx:17,20`: `text-[11px]` → `text-xs`, `text-warning` → `text-warning-ink`. Line 19 (`MUTED_PILL`): `CHIP_TONE.neutral`.
- `devices/RebootScheduledBadge.tsx:115`: `text-warning` → `text-warning-ink`.
- `devices/DeviceQueuedActions.tsx:248`: `text-warning` → `text-warning-ink`.
- `scripts/ExecutionDetails.tsx`, the line under the status in the banner: `text-muted-foreground` is 4.1 to 4.4 on the tints and 4.2 on grey in light → `text-foreground/80`.

**Point 8, classes that say the same again** (can go: `dark:[color-scheme:dark]`)
- `admin/AiModels.tsx:445,471,533,552`; `admin/LlmProviderCatalog.tsx:582,593,605,883,893,926,941,965,1031`; `admin/ThirdPartyCatalogEditor.tsx:109,127,139,152,189,201`; `admin/PreviewFeatureDialogs.tsx:95`; `contracts/ContractEditor.tsx:1147`.

**Documentation**
- `apps/web/DESIGN.md`, form fields: "The dark theme sets `color-scheme: dark` and the colours of tick boxes and radio buttons, once, in `globals.css`. Set neither on a single field. A locked box is grey."
- `docs/agents/ui-coherence.md`, cards: "`DataCard` breaks a word that is longer than the card. Names need no class of their own; pills and buttons keep whole words."

## Release note

- In dark mode, tick boxes, radio buttons, calendar buttons and the lists of selects are dark.
- Tick boxes that cannot be changed are grey.
- A very long name no longer makes a page scroll sideways on a phone.
- The AI verdict on an alert is easier to read, and its thumbs are larger.
- Status marks of alerts, script runs and software deployments are readable in light and dark mode.

## Pull request text

**Title:** fix(web): dark form fields, long words in cards and readable status marks

**Body:**

Refs #14905

**Dark mode.** `.dark` sets `color-scheme: dark`, so the browser draws calendar buttons, select lists and scroll bars dark. Tick boxes and radio buttons take the background of a field and an edge that is seen. Ticked and half ticked keep their blue. Documents on white paper stay white. One that cannot be changed is grey in both themes; the grey waits 300 ms, so a box that is locked only while it saves does not blink.

**Long words.** `DataCard` breaks a word that is longer than the card, so a name of 50 letters no longer widens patches, rings, jobs, network changes, monitors and checks at 360 px. Pills and buttons keep whole words. The dashboard groups, the site select of the topology and the contacts of a site do the same.

**AI verdict.** No faded text, 12 px, buttons of 24 px (36 px on a phone) with a tooltip.

**Status marks.** Alerts, script runs and deployments use `CHIP_TONE` and the ink tokens; tests check 4.5:1 in both themes.

**Tests.** `globals.darkFields.test.ts` reads the built stylesheet and checks which rule wins in each state. Contrast tests cover the alert, run, deployment and verdict marks.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mip2oXAvVthpgmvnSN
