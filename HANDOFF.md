# Handoff: policies, alerts and suggested fixes after the second walk

Branch `fix/policies-alerts-fixes-second-walk`, from `origin/fix/shared-parts-joined-51`. `W/` is `apps/web/src/components/`. No pull request is open.

| Point | State | What was done, or where it was seen |
|---|---|---|
| 1 Reader of a policy and the old alert rules | fixed now | `MonitorsTab.tsx` shows both lists for reading; `readOnly` goes to `NeedsConversionPanel` and `ConversionLedger`; no Convert, Retire or Undo. Only for readers whom the server lets read the lists, see Deviations |
| 2 Automations on a phone | fixed now | The row wraps, the bin stays inside it, the expression is one piece |
| 3 Strip "Applies to" on a phone | was fixed already | `W/configurationPolicies/AppliesToStrip.tsx` has `flex-wrap` and `basis-full sm:basis-64`. Measured at 360 px: the sentence is on its own line, 294 px wide, 3 lines; "Kiosks" and "3 devices" are on separate lines |
| 4 Window "Applies to" | fixed now | The title is seen once (the group keeps its name for a screen reader); the search has one border, and the focus ring is on it |
| 5 Tab Monitors | fixed now | Label and button are apart; "Attach all built-in monitors" looks unusable while it is off. The reason as a description needs two files of others, see Lines |
| 6 A comma alone at the start of a line | fixed now | The name of a device is running text (`ApprovalNames.tsx`), which also covers chat and the inbox |
| 7 A suggested fix names bare ids | fixed now, in words; **the real names need lines of others** | `SuggestionRow.tsx` shows no id and the action once by its name. It takes `device` and `sourceTitle`; until the pages pass them it says "One device" (a link) and "This alert" |
| 8 Patches with the keyboard | fixed now | Approve and Decline can be reached, say why they are off and do nothing |
| 9 Sensitive data in the dark theme | fixed now | All 19 chips at least 4.5 in both themes, also on a hovered and a selected row |
| 10 Add software package on a phone | fixed now | The three choices wrap |
| 11 Tabs above Alerts on a phone | was fixed already | `W/alerts/AlertsTabStrip.tsx` brings the current tab into view with `lib/scrollWithin`. Measured at 360 and 375 px, English and German: "Delivery" ends at the edge of the strip |
| 12 List of alerts at 1280 px | fixed now for one organization; in part for all organizations in German | The verdict stands before the status and the title is narrower. See Deviations |
| 13 Tab Alerts of a device | fixed now | Heading in one line, sign at 16 px |
| 14 A channel opened for reading | was fixed already | `NotificationChannelForm.tsx` (about 350 and 947 to 965): one "Close" outside the locked part, no Save, and the scrolling part has `tabIndex`, `role="region"` and a name; `ChannelsSection.tsx` passes `readOnly`. Seen in the code and its tests, not in a browser |

## Deviations

1. **Point 1, "without any button".** Nothing that writes is there. "Retry" after a fault and "more" in a long history stay, because both only read. The lists stand below the locked form, so that these two work.
2. **Point 1, who sees the lists.** They need `alerts:read`, which both reads ask for. The server also refuses them (403 or 404) to some readers, for example a person limited to one site. Those people see nothing, as before, instead of an error that they can do nothing about. A reader without `devices:write` but with full access to the organization does see them. Changing that is a matter of the API, which was out of bounds.
3. **Point 7.** `SuggestionRow.tsx` was the only file named, and the names live in the pages around it. The button "Run disk_cleanup" still shows the code; the point was about the preview.
4. **Point 7, words.** In the same block, French now uses "appareil" throughout, and two Turkish sentences that had been cut in half are whole.
5. **Point 8.** The sentence above the list stands in `PatchesPage.tsx` and has no id. The same sentence is in the bar, hidden, as the description of the two buttons.
6. **Point 12.** At 1280 px with one organization, both thumbs are in view in English and German. With the column Organization they are in view in English; in German the thumbs are still 33 to 57 px under the actions (before: 207 to 252 px in the two languages). The list scrolls sideways to them. The title is 240 px wide instead of 280, or 200 with that column, only while there are verdicts and below 1536 px.
7. **Review.** What the reviewer found is in one commit of its own (`27c743329d`), not folded into the commits of the points. Two small commits after it correct tests.

## Checks

| Check | Result |
|---|---|
| Web tests: the nine changed folders, every test that reads the source from disk, and the language tests | 1224 of 1224 files ran (21,379 tests). 4 files failed: three `PatchesPage` files expected `disabled` from the buttons of point 8; they are corrected and pass (3 files, 61 tests, run again alone). One is red without this work, see below |
| `npx astro check` in `apps/web` | 7253 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 81 of 82 steps passed. `golangci-lint` failed because `pcap.h` is missing on the machine; no Go file was changed |
| API, contract and integration tests | Not run: nothing in `apps/api` was changed |
| Review by a second reader | One round, 7 findings: 6 fixed; the missing names in the preview (point 7) are in Lines |

**Red on the start branch too:** `W/shared/EntityLink.wholeName.test.ts` names `W/cisHardening/CisRemediationRow.tsx` and `W/devices/time/TimeDeviceList.tsx`. Neither those files nor the test were touched here. The full list ran before the last two commits, which change tests only.

## What was seen red

Each test ran against the old source first and failed for the reason named.

| Point | Failure on the old source |
|---|---|
| 1 | No panel for the reader; two buttons in the panel with `readOnly`. Review: the panel with the error was there for a 403 and a 404 |
| 2 | No element holds the expression alone |
| 4 | The legend is not `sr-only`; the input has no `border-0` |
| 5 | The label and the button have no common row with a gap |
| 6 | The link has `inline-flex` |
| 7 | Seven cases with an id or the code of the action in the preview, and the existing test of the panel with its new expectations |
| 8 | The button does not take the focus |
| 9 | All 19 chips, for example "PII" 2.1 and "Open" 2.4 in the dark theme, "High" 4.0 in the light one |
| 10 | The group has no `flex-wrap` |
| 12 | The verdict is the column after the status |
| 13 | The heading has no `sm:whitespace-nowrap` |

Measured in a browser before and after (built app, made-up answers, 360, 375, 768, 1024 and 1280 px, English and German):

| Point | Before | After |
|---|---|---|
| 2 | Bin 109 to 177 px outside the row at 360 and 375 px; expression in 3 lines | 17 px inside at every width; 1 line |
| 4 | Input with a border of its own, box 56 px high | No border of its own, box 38 px |
| 5 | Label and button touch at every width | At least 41 px apart, or on two lines (German, phone) |
| 6 | Commas at the start of a line up to 1024 px | None at any width |
| 10 | 322 px (English) and 370 px (German) in a window of 328 px | 278 px, inside |
| 12, one organization | Second thumb 67 px (English), up to 112 px (German) under the actions | 107 px (English), 43 px (German) before them |
| 13 | English: 2 lines, sign 10 to 14 px, at 768, 1024 and 1280 px | 1 line, 16 px |

## To look at in a browser

1. Policy → Monitors as a person with `alerts:read`, without `devices:write`, with access to the whole organization. Data: an organization policy with one old alert rule. The rule and the history are there, without Convert, Retire or Undo.
2. The same page as a person limited to one site. Neither list and no error.
3. Policy → Monitors as the person of step 1, with no built-in monitor attached: "Attach all built-in monitors" is pale and does nothing.
4. Patches as a person who may not decide, two patches ticked: Tab reaches Approve and Decline, the screen reader says why, Enter does nothing, and the button does not move when pressed.
5. Chat with an approval for removing software from four devices, one with a name longer than a line: no comma at the start of a line.
6. `/alerts/<id>` with an accepted suggested fix: no id in the preview. After the lines below are in: the name of the device and the title of the alert.
7. Sensitive data in the dark theme: findings of each kind, risk and status, and scans in each state.
8. A notification channel as a person without `alerts:write`: one Close that works, and the arrow keys scroll the form.

## Decisions for the owner

1. **Show the waiting rules to every reader of a policy?** Recommendation: yes, with a read gate for the preview and the history in the API, as a change of its own.
2. **German list of alerts with all organizations at 1280 px.** Recommendation: leave it, or drop the word for "confidence" from the small badge (`W/alerts/AlertVerdictBadge.tsx`), which gives the room.
3. **"Run disk_cleanup" on the button of a suggested fix.** Recommendation: use the same names as the preview (`builtinActions.*` are there in all 8 languages).

## Lines for files of others

**`W/remediation/RemediationSuggestionsPanel.tsx`** (needed for the names of point 7)
```tsx
// RemediationSuggestionsPanelProps
  device?: { id: string; name: string | null | undefined } | null;
  sourceTitle?: string | null;
// function SuggestionsPanel({ …, device, sourceTitle }: RemediationSuggestionsPanelProps)
// at <SuggestionRow key={suggestion.id}
      device={device}
      sourceTitle={sourceTitle}
```

**`W/alerts/AlertDetailPage.tsx`** (about 281) and **`W/alerts/AlertDetails.tsx`** (about 184): add to `<RemediationSuggestionsPanel`
```tsx
device={isDeviceAlert(alert) && alert.deviceId ? { id: alert.deviceId, name: alert.deviceName } : null}
sourceTitle={alert.title}
```
`deviceName` can be the words for an unknown device; these then stand there as the name.

**`W/alerts/CorrelatedAlertGroups.tsx`** (about 883) and **`W/devices/AnomalyEpisodeCard.tsx`** (about 225) need nothing: the words "This root cause analysis" and "This anomaly" stand there.

**`W/configurationPolicies/featureTabs/FeatureTabShell.tsx`** and the page (point 5): the reason why a form is locked has no id. On the element `config-policy-read-only` of the page add `id="config-policy-read-only"`, and in the shell
```tsx
<fieldset disabled={readOnly || locked} aria-describedby={readOnly ? "config-policy-read-only" : undefined} className="min-w-0">
```

**`W/patches/PatchesPage.tsx`** (about 1083 to 1106, optional): give the three notices `id="patches-decision-reason"` and pass it to `PatchList`; the hidden sentence in the bar can then go.

**`W/monitoring/MonitorEditor.tsx`**: nothing.

**`W/cisHardening/CisRemediationRow.tsx`** and **`W/devices/time/TimeDeviceList.tsx`** (for the test that is red on the start branch): beside `[&_.truncate]:whitespace-normal` add
```
[&_.truncate]:line-clamp-none [&_.truncate]:[word-break:normal]
```

**`apps/docs/src/content/docs/features/configuration-policies.mdx`** (after line 242)
```
If you can read a policy but not change it, its **Monitors** tab can still show which
older rules wait for conversion and what was converted. Converting them needs someone
who can change the policy.
```

One private note for the orchestrator: `MonitorsTab.tsx`.

## Release note

- The Monitors tab of a policy shows people who can only read it which older alert rules still wait for conversion.
- The preview of a suggested fix says what runs and where in words instead of ids.
- On the Patches page, the keyboard and screen readers reach Approve and Decline when you may not use them, and say why.
- The labels on Sensitive data are readable in the dark theme.
- The votes on an AI verdict are in view on a 1280 px screen.
- Policy automations, the window "Applies to", the package form, approvals and a device's alert history fit small windows.

## Pull request text

**fix(web): policies, alerts and suggested fixes after the second walk**

Refs #14905

Eleven small fixes from a walk through the running product, one commit each, then one commit from the review and two that correct tests.

- **Policies:** a reader sees which old alert rules wait for conversion, without anything that writes. A reader whom the API refuses sees neither list nor an error. The row of an automation wraps and keeps its schedule in one piece. The window "Applies to" has one title and one border around the search. In the tab Monitors, label and button are apart, and the attach button looks off when it is off.
- **Alerts:** the AI verdict stands before the status, and the title gives up some width while there are verdicts, so that both votes are in view at 1280 px. The heading of a device's alert history stays in one line.
- **Suggested fixes:** the execution preview shows the name of the action, and words instead of ids. `SuggestionRow` takes `device` and `sourceTitle` for the pages that know them.
- **Approvals:** device names are running text, so no line starts with a comma.
- **Patches:** Approve and Decline use `aria-disabled` with a guard and a description for a person who may not decide.
- **Sensitive data:** chips use the shared tones, or a dark half of their own, at 4.5 or more in both themes.
- **Software:** the package sources wrap on a phone.

No API change, no migration, no new setting. New texts are in all 8 languages.

Checked: the web tests of the changed folders, every test that reads the source, and the language tests (1224 files); `astro check` with 0 errors; the layouts in a browser from 360 to 1280 px in English and German. `EntityLink.wholeName.test.ts` is red on the base branch too, for two files that are not in this change.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFkStKm7NqxdF8PtKV
