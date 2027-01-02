# Handoff: policies, a lost answer and two people on one policy

Branch `fix/lost-answers-policies`, from `origin/fix/shared-parts-joined-63`. No pull request was opened.

The sections up to "Pull request text" describe the first round; where the second round changed something, it says so. "Round 2" is at the end.

| Point | Result |
|---|---|
| 1. A new policy whose answer is lost | fixed now (`e4bd73ff0e`) |
| 2. A feature save without an answer, and "already linked to this policy" | fixed now (`5f61a049da`) |
| 3. Two people on one feature | fixed now (`8295e88c90`) |
| 4. The details form sends both fields | fixed now (`57fc54f426`) |
| Review of 1 to 4, one round | `f086e6e201` |

## Deviations

1. There is a fifth commit, for the findings of the review. They touch points 1 to 4 together.
2. While the page does not know the result, the form of the feature is locked too, not only Save. What was typed stays visible.
3. While it is not known whether a new policy exists, its name, description, owner and parent are locked, with the reason (`PolicyCreateHeader.tsx`). Otherwise text typed in that time would be lost, or a second policy made.
4. (Done in round 2.) In the Activate drawer there is no Retry button and no automatic repeat, because `AppliesToPanel.tsx` is not in "Yours". The page looks once. When that fails too, the message says so, and the next press of the button looks for the policy before it creates one.
5. A refused feature save looks as today: toast, banner, and the line by Save. A refused create now stands once, in the banner.
6. Every later save of a feature makes one more read first.
7. The settings that somebody else changed are named for Event Logs, Maintenance, Patches, Remote access, Assist, Warranty, PAM and Vulnerabilities, with the words of the tabs. For other features the question comes without names.
8. "The saved settings differ from what you chose" can appear after a save that did work, when the server rewrote a value (for example the actions of an automation). Nothing is lost: saving again settles it.
9. (The messages are done in round 2, the question is not.) Remove on Monitors is a save in the code (`MonitorsTab.tsx`), so its question and its "not saved" message speak of saving.
10. Not covered, as no point asks for it: a lost answer to Remove, Reset to parent, Activate, Deactivate, Apply and Delete.

## Tabs that save their own way

All 26 feature tabs save their settings through `useFeatureLink`, so all of them get points 2 and 3. These parts inside tabs save by themselves and stay as they are:

- `BackupTab.tsx`: testing, creating and changing a backup destination
- `PatchTab.tsx`: creating and changing an update ring
- `StorageKeyRevocationCard.tsx`: the actions on a storage key
- `WakeStatusPanel.tsx`: the actions for one device
- `MonitorsTab.tsx`: converting old rows; after that, and after Reset, it reads the links itself

## Checks

All on the last commit, and all passed in the end:

| Check | Result |
|---|---|
| `src/components/configurationPolicies`, `src/lib/i18n`, `src/locales` | 193 of 193 files, 3762 tests |
| Every web test that reads the source from disk | 250 of 250 files, 5848 tests, 1 todo |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 of 81 steps in the run |

The one failed step of `pnpm pre-pr` was `golangci-lint`: the C header `pcap.h` was missing on the machine. With the header installed, the same command passed on its own; `pnpm pre-pr` as a whole was not run again. This branch changes no Go file.

No API file was changed, so no API, contract or integration suites were run. `translationCoverage.test.ts` needed no new count.

## Seen red

Each run used the new tests on the product code of the commit before.

- Point 1: 6 of 7 red (second policy made, old message shown). The slow answer was green already.
- Point 2: 7 of 9 red (no "Saved", wrong text, no Retry). Refusal and slow answer were green already.
- Point 3: 9 of 10 red (no question came; the slow read saved twice). "Unchanged: saves without a question" was green already.
- Point 4: 7 of 11 in the file red, among them "the details form saves through runAction and Cancel restores", which now expects only the name.
- Review: 10 red.

Two existing tests were changed besides the one you named:
- `useFeatureLink.test.ts`, "falls back to a neutral error…": it answers 400 now, as 500 means "nobody knows".
- `ConfigPolicyDetailPage.appliesTo.test.tsx`, "saving details…": it changes the description before it saves, as an unchanged form sends nothing.

## Seen in a browser already

Chromium with made-up answers, English, 1280 and 360 pixels wide:
- Every answer 8 seconds late: Save (both steps), Remove and the details form say "Saving..." or are disabled the whole time.
- The question, the failed read, "not known" and "not saved", on both widths; the focus goes to Cancel, and back to Save after Escape and after "Load the saved settings".

For Activate, Deactivate, Delete and removing an unavailable feature only the code was read: their buttons are disabled or blocked while they work.

## To look at in a browser

Data: an MSP user with write access, and a second browser with another such user.

1. Policy "A" with Event Logs set here. Open it in both browsers. Set the retention to 60 in one and save. Change "Max events per cycle" in the other and save. Expect the question with "Retention (days)". Try all three buttons.
2. The same with Backup (a profile and the organization's default destination), Monitors (own check interval) and an automation. The test server of this branch knows only Event Logs.
3. A new policy with a name and Event Logs. Block the answer of `POST /configuration-policies` in the developer tools, then press Save. Expect one policy in the list and the feature saved.
4. The same, and go offline before the answer. Expect locked fields, a waiting Save with the reason, and that it goes on by itself when online again.
5. A new policy, Activate with one target, answer of the create blocked, then offline. Expect both buttons to wait with the reason and a Retry; back online it goes on by itself. Expect one policy, active.
6. Slow line (8 seconds for each answer): Activate, Deactivate, Delete, Apply, and removing an unavailable feature on an MSP-managed policy.
7. A screen reader on the "not known" notice and on the question.
8. The question in German and French at 360 pixels.

## Decisions for the owner

1. Should Activate, Apply, Remove and Delete get the same rule for lost answers? Recommendation: yes, as its own piece of work. Apply first, because a repeat is refused as already assigned.
2. Should the API give "already linked to this policy" a code? Recommendation: yes. The page now takes every 409 without a code on a first save for this refusal.
3. Should the API itself refuse a save over a newer version? Recommendation: later. The page reads just before it saves, so two saves within the same moment can still pass each other.

## Lines for files of others

None are left: the drawer and Remove on Monitors are done in round 2, and you wrote that the docs sentences are in.

## Release note

Configuration policies: when the answer to a save is lost, the page now checks what was stored and says so, and the page looks for the policy before it creates one. When somebody else changed the same feature while you were editing, Save asks before it replaces their settings. Changing a policy's name no longer writes back an older description.

## Pull request text

fix(web): lost answers and two people on one configuration policy

When the answer to a save on the configuration policy page got lost, the page called it a failure. A second press then made a second policy, or was refused with "already linked to this policy". Two people on the same feature replaced each other's settings without a word, and a change of the name wrote back an old description.

- Creating a policy: after a lost answer the page looks for the policy by name, owner and time, and goes on with it.
- Saving a feature: after a lost answer, or the refusal that it is already linked, the page reads what is stored. The same settings are a success. Different ones are shown as saved state, and the person's own stay in the form, unsaved.
- Before a later save the page reads the stored settings again. If they changed, nothing is sent and the person chooses: load the saved settings, or save their own anyway.
- The details form sends only the field that changed.
- While the result is not known, Save waits with the reason. The check repeats when the browser is online again or the window comes back, and on Retry. The Activate drawer and the header of a new policy do the same.
- "Save mine anyway" stores every value the form shows, also where Remote access and Monitors send only what was edited.

Two existing tests changed with the behavior: a 500 to a feature save now means "not known", and a details form without a change sends no request.

Web only: no API change and no migration. New words in all 8 languages.

Tests: `ConfigPolicyDetailPage.lostAnswer.test.tsx` runs the whole page with real tabs against an API that remembers, with answers lost before the server, lost after it, refused and slow.

Refs #14905

## Round 2

Same branch, last commit `85c984ef34`. No other branch was merged and no pull request was opened. Each "red" run used the new tests on the product code from before the repair.

| Point | Result | Commit |
|---|---|---|
| 1. "Save mine anyway" stores all that the form shows | fixed now | `d7d680827c` |
| 2. The check for a policy is refused | fixed now | `0129f77cfd`, `85c984ef34` |
| 3. Locked fields with no way on | fixed now | `0129f77cfd`, `85c984ef34` |
| 4. "The saved settings differ" although they are equal | fixed now | `67da0b0f25` |
| 5. The region of the notice "not known" | fixed now | `304bb7da05` |
| The Activate drawer: Retry and automatic repeat | fixed now | `c27ccb4602` |
| Remove on Monitors: its own words | fixed now | `77589acb25` |
| Release note | changed above | |

### 1. "Save mine anyway"

One rule in `useFeatureLink.ts` for both tabs: the value that the form shows is compared with what is stored now. If they differ, or nothing could be read, the shown value goes with the save. If they are equal, it is left out, so a value that nobody chose stays not chosen.

Seen red: 8 of 11 tests in `ConfigPolicyDetailPage.savesAll.test.tsx`.
- Remote access, 5 of 6: a first save that was refused, the question, the save after that, removed by the other person, and the failed read. Green before: removed by the other person, with a value that nobody chose.
- Monitors, 3 of 5: the question, an interval of the other person where the form shows the default, and removed by the other person. Green before: the refused first save, which round 1 had repaired, and an interval that nobody chose.

Decided otherwise, or by me:
- The rule does not depend on "kept" or "mine". It also covers a late save of one's own, and a second save in a row. That second save recorded "If no one can respond" as chosen before.
- The form shows an interval from the parent or the default, and the other person set one of their own: "Save mine anyway" then stores the shown number as this policy's own. The API cannot take an interval away again.
- The stored settings cannot be read, and the person still says "Save mine anyway": "If no one can respond" is sent, and so recorded as chosen. Leaving it out could say "Saved" over somebody else's value.
- The other person removed Remote access, and the form shows "block": the value is left out. A read does not tell whether it was chosen, and "block" is what the API uses then. Another value is sent.

**All 26 tabs looked through.** No third tab has this fault. The API keeps a value that was left out only for these two; for every other feature it replaces the settings as a whole. Five tabs leave keys out, and what is missing then means the same as what the form shows:
- Assist: an empty portal address, no links, no branding, and the automatic mode
- Containment: the dead-man time while it is 0
- Backup: the day, the time window and retention numbers that are not set; with a profile also the paths and the mode
- Security agents and Vendor updates: a vendor that was never set

Software policy and Peripheral control send only the linked item. Warranty does not send who agreed to the HP collection; the server writes that itself.

### 2. The check is refused

A refused check (429, 403 and so on) ends the save: nothing is sent, the message says that it is still not known, and the fields stay locked. The same holds when the list is readable but the features of a policy that fits are refused; a 404 there means that it is gone.

Seen red: 1 page test (the second press made a second policy) and 1 of 4 in `findLostPolicy.test.ts`.

By me: while it is not known, a change of the organization in the header no longer changes the proposed owner. The next press would have sent another policy without looking first. This has no test of its own.

### 3. Locked fields

The line over the fields has a Retry, and the check is repeated on `online` and when the window comes back. That starts when no save looks for the policy any more, so there is one Retry at a time. A found policy opens, with one message. If there is none, the line says so and the fields are free; after a pressed Retry the focus goes to the name.

Seen red: 4 tests (Retry, back online, the focus, and the line standing there before its text).

### 4. What the server adds

Compared with `configurationPolicy.ts` and the schemas the routes use. Three tabs send less than the server stores: Maintenance (the three notification settings), Backup with a profile (the mode), and Containment (time limit, dead-man time, remote relay, signed release). Such a key counts as nothing else only with its default value. All other tabs send every key that has a default.

Seen red: 4 of 7 new tests in `storedFeatureLink.test.ts`.

By me, found while comparing:
- A linked item that was not sent, for example an update ring of the other person, now makes it "different". Before, it was called saved.
- So does a nested setting that was not sent, for example a backup window. Its test was red before too, but because of the mode.
- Inside the lists of automations and compliance rules, a further key of the other person is still not noticed.

### 5. The region

`LostAnswerNotice` stays mounted, with an empty region until there is text. The line over the locked fields does the same. Seen red: 2 tests, and 1 for the line.

### The Activate drawer

It uses the same notice, with words of its own. Both buttons wait with the reason, the targets are locked, and the activation goes on by itself once the policy is found. Closing the drawer stays Cancel: nothing is activated later, and the header offers the check.

Seen red: 5 of 9 tests in `ConfigPolicyDetailPage.activateDrawer.test.tsx`. Lost before, lost after, refused and slow were green already when the check worked.

### Remove on Monitors

Own words for "not removed", "not known" and "not removed, and somebody else changed them". In the last case the form shows what is stored. Seen red: 4 of 5; "lost after the server" was green already.

By me: if somebody else removed the settings already, Remove sends nothing and says that they are removed. Before, it asked whether to save them as new settings. The question when somebody else changed them still speaks of saving.

### Tests that were changed

- `usePolicyActivation.test.ts`: the test for a failed check is replaced, as the drawer now repeats it. `onActivate` gets a second argument.
- `AppliesToPanel.test.tsx` and `MonitorsTab.test.tsx`: one expectation each, for a new argument.

### Checks

All on the last commit, all passed:

| Check | Result |
|---|---|
| `src/components/configurationPolicies`, `src/lib`, `src/locales` | 519 of 519 files, 9444 tests, 1 todo |
| Every web test that reads the source from disk | 250 of 250 files, 5848 tests, 1 todo |
| `npx astro check` | 0 errors, 0 warnings |

The two test runs overlap.

`pnpm pre-pr` was not run again, and nothing of round 2 was looked at in a browser. No API file was changed.

### To look at in a browser, besides the list above

1. A new policy: go offline before the answer, press Save, then go to another feature. Expect the locked line with Retry in the header, at 360 pixels too.
2. The drawer with the notice and both buttons at 360 pixels, in German.
3. Remote access and Monitors in two browsers, as in step 1 of the list above, with "If no one can respond" and the check interval.
4. A screen reader: the notice, and the line over the locked fields, are read when they appear.
