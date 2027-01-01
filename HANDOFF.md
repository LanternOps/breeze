# Handoff: wave 4b (#15463), the deployment list, the deployment page, cancel, retry and the docs

Work branch: `feature/15447-deployment-policy-windows/wave-15463`, started from `main` at `03d6c686df`. **No pull request was opened**, as asked; its text is below.

## Read first: what this wave expects from the server

No name, type or text of "The contract" was changed. **One addition is needed from wave 3b: `windowTimezone`** (IANA name) on each row of the results read. The contract asks for times in the window's own zone but names no field that carries it. Without the field the page still works: it shows the viewer's time and names that zone.

All of these answers are mocked in ONE file: `apps/web/src/components/software/deploymentPolicyWindow.testkit.ts`. If the server differs, change them there.

**A deployment**, in the list and as `data` of `GET /software/deployments/:id`. `waiting` is a **part of** `pending`:

```json
{
  "id": "…", "orgId": "…", "name": "Reader for everyone",
  "scheduleType": "policy_window", "scheduledAt": null, "dispatchedAt": null,
  "createdAt": "2027-01-01T10:00:00.000Z", "status": "pending",
  "counts": { "pending": 15, "waiting": 12, "inProgress": 0, "completed": 0, "failed": 0, "cancelled": 0, "total": 15 }
}
```

The list also sends `type=policy_window` as a filter.

**The results read**, `GET /software/deployments/:id/results?limit=200[&offset=][&status=][&waiting=true][&orgId=]`. The fields of today, and these:

```json
{
  "data": [{
    "id": "…", "deviceId": "…", "status": "pending", "queuedOffline": false, "sentAt": null,
    "waiting": true,
    "windowOpensAt": "2027-01-03T07:00:00.000Z",
    "windowClosesAt": "2027-01-03T09:00:00.000Z",
    "windowTimezone": "America/New_York",
    "waitUntil": "2027-02-05T10:00:00.000Z",
    "windowReason": null,
    "missedWindow": false,
    "cancelRequested": false
  }],
  "total": 1
}
```

- `waiting=true` returns only rows that wait, and `total` counts those.
- `windowReason`: `null`, `"none"`, `"opens_too_late"` or `"earlier_install_may_run"`. A row whose window was **not looked up yet** must have `null`, not `"none"`: the page then says "Its next opening is being looked up."
- `windowOpensAt` without `windowClosesAt` is taken as a mark and is never shown as a date.
- A row that failed because no window came keeps `windowReason: "none"` or `"opens_too_late"`: the link to Configuration Policies depends on it.

**Cancel**, `POST /software/deployments/:id/cancel`, body `{}`:

```json
{
  "data": { "…": "the deployment with its counts after the cancel" },
  "cancelledQueuedCommands": 1,
  "cancelledWaiting": 2, "cancelledQueued": 1, "alreadyHandedOver": 1
}
```

With 0/0/0 the page looks at `data.counts`: something still open reads "every install that is left has already started", else "had already ended".

**Retry**, `POST /software/deployments/:id/retry`, body `{ "deviceIds": ["…"] }`, never empty and 1,000 at most:

```json
{ "retriedDeviceIds": ["…"], "skippedDeviceIds": ["…"] }
```

A 2xx answer without `retriedDeviceIds` is shown as "not known whether the retry was accepted", and the deployment is read again. To find the devices, the dialog reads `results?status=failed&limit=500` (and `offset=500`).

**Types that were missing** are in one new file beside the components: `apps/web/src/components/software/deploymentPolicyWindow.ts` (`PolicyWindowResultFields`, `PolicyWindowCancelNumbers`, `RetryAnswer`). The shared types of wave 3a are copied with no change.

## What was asked for, and where it stands

| Asked | State |
|---|---|
| An older server: everything as today, recorded first | Done. 7 tests, green before and after the change |
| List: both texts, the new type, an unknown type shows its word | Done |
| Page: **To start**, filter for waiting rows, every device state with its reason | Done |
| No window: when the wait ends, and the way to change it | Done, per row and once above the table |
| Polling 5 s / 60 s / none, none while the tab is hidden, late answers dropped, a failed read said once | Done |
| Cancel: numbers, what becomes of them, "Cancelled too late" until the outcome is known | Done |
| Retry: asks first, names exact devices, says an installer may run again | Done |
| A second press does nothing | Done, for both |
| Times in the window's zone, and the viewer's when it differs | Done in the web; needs `windowTimezone` from 3b |
| 8 locales | Done: `policyWindow` blocks inside `deploymentList`, `deploymentProgress` and `cancelDeployment` |
| Docs, glossary row, page record, docs index | Done |
| Wave 4a's files | Not touched |

**The docs describe the whole released feature. They must ship together with wave 4a**, and parts of them describe 3b and 3c.

## Pull request text

**Title:** `feat(web): deployments in maintenance windows show who waits, who has no window, and what cancel and retry do`

```markdown
## Summary

Wave 4b of software deployments in the maintenance windows of Configuration Policies: the deployment list, the deployment page, cancel, retry and the docs.

- The list says "Starts in maintenance windows · 12 of 15 to start" and filters by the new type.
- The page counts what is **To start** apart from what is **On its way**. Each waiting device says when its window opens, in the window's time zone and in the viewer's when that differs. A device without a window says so, with the date its wait ends and a link to Configuration Policies.
- Cancel names how many devices have not started and how many installs may already be with a device. A device whose install was already handed over reads "Cancelled too late" until its outcome is known.
- Retry asks first, sends exactly the devices it asked about (1,000 at most), and says that an installer may run again on a device that never answered.
- The page is read every 5 seconds while an install is on its way, once a minute while devices only wait, and not while the browser tab is hidden. The pause for a hidden tab applies to every deployment.

A server that does not send the new fields gets the list, page, cancel and retry of today (`deploymentsOfOlderServer.test.tsx`).

The docs describe the released feature, so this ships together with wave 4a. The fields come from waves 1b-7 and 3b; the answers are mocked in one file, `deploymentPolicyWindow.testkit.ts`.

## Linked Issues

Closes #15463
Refs #15447

## Merge Danger

**Door:** two-way

**Blast radius:** the software deployment list and the deployment page

## Type of Change

- [x] New feature

## UI coherence (section 6)

- Page type: no new page. The existing list and the existing record page of a deployment.
- Shared parts used: `FilterSelect`, `ListPager`, `StateRegion`, `ErrorState`, `EmptyState`, `NoMatchState`, `ConfirmDialog`, `ProgressBar`, `EntityLink` styling, `lib/dateTimeFormat`, `lib/i18n/format`, `runAction`.
- Hand-written tables, overlays, tab strips, search boxes and local formatters added: 0. The existing result rows gained states. `windowTime` only combines two calls of the shared formatter.
- New noun: "Starts in its maintenance window", with its row in the glossary.

## Testing

- [x] Added new tests
- [x] Manual testing: the real components with the rows of the fixture, in a browser, in light and dark and at phone width

Evidence:

- Web, `npx vitest run` over the changed folders, `src/locales`, `src/lib/i18n`, `src/components/shared` and every test that reads the source from disk: 426 of 426 files, 7,642 tests passed, 1 todo.
- After the last round of fixes, the deployment folder (`components/software`) and every test that reads the source from disk again: 305 of 305 files, 5,969 tests passed, 1 todo.
- API, `npx vitest run contract aiToolsDocs mcpGuidancePromptTools`: 297 of 297 files, 9,754 tests passed, 3 skipped.
- `pnpm pre-pr`: 64 passed, 0 failed, 0 skipped.
- `pnpm --filter @breeze/docs check`: 0 errors. `pnpm --filter @breeze/docs build`: 220 pages. `pnpm test:docs-automation`: 6 of 6.

Left to CI: the whole web suite, the whole API unit suite, the integration suites and the browser end-to-end suite.

Outside the plan's file list: nothing that a repository test asked for. `packages/shared/src/types/policyWindowDeployment.ts` and its export are copied from wave 3a with no change.

## Not verified

- Against a real server: waves 1b-7 and 3b were not there, every answer is mocked.
- With a screen reader.
- The translations were not read by native speakers.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence statement above

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Deviations

1. **Tiles.** §5.2 adds one tile. For these deployments **To start** and **On its way** replace *In progress* and *Pending*; otherwise a waiting device would be counted in two tiles.
2. **Hidden tab.** The pause applies to all deployments, not only those in windows.
3. **Type filter in the address.** `deploymentLinks.ts` was off limits, so `parseListView` in `deploymentPolicyWindow.ts` keeps `policy_window` in the address. One entry in `LIST_TYPES` there would replace it.
4. **The new type filter on an older server.** That server refuses the value, and the list shows its load error. Since round 2 a button under the error takes the filter away.
5. **Retry's sentence is conditional** ("If a device never answered …"), because no field says which device never answered.
6. **Cancel's numbers follow the page until the yes**, then stay while the request runs. They are never sent: the request body is `{}`.
7. **`deployments.mdx`.** The intro, step 5 and one new paragraph were edited. Another open change edits this file, so a small merge conflict is possible.
8. **`docsIndex.json`** was generated, then reduced to the entries of the five changed pages: on the start commit it was already out of date for about 48 other pages.
9. **Texts that the server sends** (why a device failed or was cancelled) are shown as sent, in English.

## What a person should look at in a browser

Needs the waves 1b-7 and 3b, and a deployment with `scheduleType: "policy_window"`.

1. Software > Deployments: the status reads "Starts in maintenance windows · x of y to start". Filter by the type, reload: the filter stays.
2. Open it. Compare a device whose window opens later, one whose window is open, one without a window, and one offline with a queued install. They must read differently at a glance.
3. Press **To start**: only waiting devices. Press it again: all.
4. Leave it open while devices only wait: the line says once a minute. When an install starts it says every 5 seconds.
5. Cancel while one install is with its device. Compare the numbers of the question with the message afterwards. That device reads "Cancelled too late", then its real result.
6. **Retry failed** with one failed device while others still wait. The device goes back to waiting.
7. Repeat 2 and 5 in the dark theme, at phone width, and in German (the longest texts).

Done here, with fixture rows and not with a server: every device state, the list, both dialogs; light, dark and phone width, in English only. Nothing overflowed the page. Two things were corrected after it: the type chip broke apart on a phone, and the status column squeezed the window times. In the dark theme the older chips (Completed, Failed, Cancelled, Sent to agent) have low contrast; that was there before and was left alone.

## What the next waves must know

- **1b-7:** the three cancel numbers and `data.counts` after the cancel; `cancelRequested` stays on the row until the outcome is known.
- **3b:** `windowTimezone`, `null` for "not looked up yet", the filter `waiting=true` with its own `total`, and `counts.waiting` as part of `counts.pending`.
- **4a:** the schedule type is exported as `POLICY_WINDOW` from `deploymentPolicyWindow.ts`. The docs call the choice **In each device's maintenance window**.
- **5:** the page is opened with the deployment's own `orgId`; nothing here assumes the organization in the header.

## Review summary

Review run: in-session reviewer subagent. One round, reading only. It found nothing that could start an unwanted install. It reported 8 points: 7 were fixed, each seen red first, and one (`windowTimezone`) is the request to 3b above. The fixes themselves were not reviewed a second time.

Fixed: the cancel question showed old numbers; a hidden cancel question could come back, and Cancel came back under another filter; a second cancel called a running deployment ended; Retry in the dialog lost the focus after a failed read; a read missed while the tab was hidden could be forgotten; a 2xx retry answer without devices was called a failure; devices without a window on another page were not mentioned.

## Checks

| Check | Result |
|---|---|
| Older-server tests, before the change | 7 of 7 |
| Existing deployment tests, before the change | 23 files, 349 tests passed |
| Web: changed folders, locales, i18n, shared components (277 files) and tests reading the source from disk (198 files, some in both) | **426 of 426 files**, 7,642 passed, 1 todo |
| API: all contract tests, docs index readers | 297 of 297 files, 9,754 passed, 3 skipped |
| `pnpm pre-pr`, with the typecheck of api, web, shared and docs | 64 passed, 0 failed, 0 skipped |
| Docs `check` / `build` / `test:docs-automation` | 0 errors / 220 pages / 6 of 6 |

The docs build and `test:docs-automation` ran before the last web fixes; no docs file changed after them.

**Seen red.** The new tests before the change: 41 of 55 failed, each for a missing behaviour. The tests for the review findings: 8 of 46 failed, then passed. The first wider run found 3 keys in `keyUsage.test.ts` that were written in a form the guard cannot read; corrected.

**Refused calls:** none.

## Not verified

- Anything against a real server, and the change between two server versions during a rollout.
- A screen reader; the look of the page in languages other than English.
- The translations by native speakers.
- The whole web and API suites, the integration suites and the end-to-end suite: left to CI.

## Decisions for the owner

1. Keep **To start** and **On its way** in place of *In progress* and *Pending* for these deployments? Taken: yes.
2. Should the server say which failed devices never answered, so that Retry can count them? Taken: a general sentence.
3. Should the filter on the results be in the address, as the filters of the list are? Taken: no, as today.
4. Some existing translations of "Retry failed" read like "the retry has failed". Left alone.

## Release note

The deployment page shows which devices still wait for their maintenance window, when it opens, and which have none.

## Round 2

Work branch now at `112a0a36a7`, two commits on top of round 1. In the text above only two places changed: the evidence in the pull request text, and deviation 4.

### What changed

1. **The link "Set a window in Configuration Policies"** opens the policies of the deployment's organization, through `orgConfigPolicies` of `lib/orgLinks.ts`: in the notice, under a waiting row and under a failed row. When the answer names no organization, the one in the page's address is used; without either, the link is the plain page as before. It also claims its click (`claimSamePageHashClick`), which the repository's guard asks of every link whose address can carry a `#`.
2. **Cancel** with all three numbers sent and all 0 says that nothing was cancelled, also when more devices are cancelled than at the question, or when `cancelledQueuedCommands` is above 0. Those two are compared only when the three numbers are not all in the answer.
3. **The filter "Maintenance windows of policies" on a server that refuses it with a 400:** the error stays, and a button **Clear filters** (the shared text) takes away this filter only. The status filter and the dates stay, and the list starts at page 1. **Try again is not shown beside it:** the shared error part never offers it for a 400, because the same request would be refused again. So the button stands alone under the error.
4. **The Retry question** has `scrollBody`: its text scrolls and the buttons stay on a low screen.

No new texts, no change in `apps/api`, `packages/` or the docs.

### Seen red

- 7 tests failed for the missing behaviour, then passed: three about the link (one of them an older test with the new address), two about cancel (the deployment ended, the deployment goes on), one about the refused filter, one about the scrolling question.
- Three more were green from the start, as a guard: no such button for a 500 or for another type with a 400, and an answer without the three numbers still says "Deployment cancelled".
- `no-bare-hash-anchor.test.ts` then failed on the new link. Corrected in the second commit, with no exception entry.

### Checks, on the final commit

| Check | Result |
|---|---|
| All of `components/software` (107 files) and every web test that reads the source from disk (198 files): no file is in both | **305 of 305 files**, 5,969 tests passed, 1 todo |
| `pnpm pre-pr`, with the typecheck of api, web, shared and docs | 64 passed, 0 failed, 0 skipped |

### Not verified in this round

- No new look in a browser: the button under the error and the scrolling question were checked by tests only. Worth a look: the Retry question on a low screen, and the list with `#deployments&type=policy_window` on a server without the feature.
- The fixes of this round were not read by a reviewer subagent.

Left as they are, as you said: the first read in a background tab, Cancel when devices on other pages are not known to be past cancelling, and the docs.
