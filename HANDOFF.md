# Copies of scripts have an owner: handoff

Branch `fix/copies-of-scripts-have-an-owner`, from `origin/fix/shared-parts-joined-47`. Five commits. No pull request.

| Point | Result |
|---|---|
| 1. Duplicate asks for the organization first | Fixed now, from the page of a script and from the row menu. **Left:** the page of a run. It has no Duplicate (see Deviations). |
| 2. Scripts of the provider cannot be ticked | Fixed now. The bar offers only Change category and Delete, and the server refuses both for a locked script. |
| 3. The note on a locked form is the shared one | Fixed now |
| 4. Documentation | Fixed now; the index is built again |
| 5a. A right given after sign-in is seen | Fixed now, on the page of a script and on the list |
| 5b. The test run when the permissions cannot be read | Fixed now |
| 5c. `VariableMenu` focuses its own button | Fixed now |

Point 5 came during the work, as a scheduled message with three small points.

## When Duplicate asks

| Who | Script | Asked |
|---|---|---|
| Partner user without all organizations | of all organizations | yes |
| Partner user | built-in | yes |
| System scope | of all organizations, or built-in | yes |
| Partner user with all organizations | of all organizations | no, the copy is for all too |
| Any partner user | of one organization | no, the copy goes to the same one |
| Organization user | any | no, the copy goes to their own |

A partner user with one organization is not asked; that organization is sent with the request.

## Deviations

- **What happened before is not what point 1 says.** No form opened as a copy. Duplicate sent the copy request at once and the server refused it, so the person got an error message and no way to choose. The fix is the same: the question comes before the request.
- **The page of a run has no Duplicate.** Neither `ExecutionDetails.tsx` nor the lists of runs offer it, here or on the base branch. I added none, because that is a new feature.
- **"The same window as the import".** The library window is a list of scripts, so it cannot hold this question as it is. Its choice of organization is now one shared part, `ScriptTargetField` in the new file `W/scripts/ScriptTarget.tsx`. The library uses it, and so does a small window (`ScriptCopyWindow`) in the shared `Dialog`.
- **"All organizations" is not offered for a copy of a built-in script.** The copy route takes only an organization there. The library import can do it.
- **Point 3:** the test id of the note is now `settings-read-only` instead of `script-read-only`; nothing else used the old one. `ReadOnlyNote` has `role="note"`, which the script's own note had, so the other pages with this note have it as well.
- **Point 5a on the list:** the list reads the account once when it holds a script that is locked as `partnerWide`. Without that, a person who was given all organizations after sign-in would be asked for one, where the server would have made a copy for all.
- A click on Duplicate before the organizations are read opens the window, also for a person with one organization. That one is then chosen already.
- **Not covered:** a right for all organizations that was *taken away* after sign-in. Nothing is asked then, and the server's refusal is shown, as before.
- Commits were amended and the branch was force-pushed (with lease) while I worked, to keep one commit for each point.

## Checks

On the final code.

| What | Files | Result |
|---|---|---|
| Web tests: all of `W/scripts` and `W/settings`, and every test that reads the source from disk | 603 of 603 | green (12,380 tests, 1 marked as to do) |
| `npx astro check` in `apps/web` | 7,229 | 0 errors, 0 warnings |
| API tests that read the documentation or its index | 4 of 4 | 3 green, 1 red (64 of 65 tests). The red one is red on the base branch too; see "Lines for files of others" |
| `pnpm pre-pr` | 81 checks | 81 passed, 0 failed, 0 skipped. A first run failed in the Go lint, because this machine had no `pcap.h`; it was installed for the second run |

No integration test ran: no route and no service changed. In `apps/api` only the built index of the documentation is different.
One reviewer read the difference, one round: five findings. Four are fixed, and the fifth is the click before the organizations are read (see Deviations).

### Seen red

- **1:** on the old script page no question appeared and the copy was sent without an organization. On the old list page 10 tests were red for the same reason. The second click on the list was a real fault in my first version (two copies), found by its test. After the review, two more tests were red first: the account read on the list, and the question for the system scope.
- **2:** the two scripts of the provider could be ticked. The two built-in cases were green before, as they should be.
- **3:** 8 tests were red because the form had its own note; 4 were red for the missing `role="note"`.
- **5a:** the account was read 0 times instead of once. With the "once" guard taken out, it is read twice and the test is red.
- **5b:** the test run was not on the page.
- **5c:** the button was focused twice instead of once.

### Measured in a browser

Chromium with the dev server and answers made up in the browser (no API), at 360, 768 and 1280 px, in English and German, as a partner user without all organizations. Before and after, on the same pages. These measurements were made before the small changes after the review (the account read on the list, the system scope, `role="note"`); none of them changes the layout.

| | Before | After |
|---|---|---|
| Duplicate, script of all organizations or built-in | request sent without an organization, no window | window opens, nothing sent |
| Window | none | 328 px wide at 360 (16 px each side), 448 px at 768 and 1280; 246 to 266 px high |
| Sideways scrolling, page and window | 0 px | 0 px |
| Focus when the window opens | none | on the choice |
| Escape (from the row menu) | none | closes, focus back on the menu button |
| Refused copy | error message only | window stays open with the choice |
| Tick box of a script of all organizations | on | off, with the reason |
| Library window | 328 x 602 (en) and 642 (de) at 360; 672 x 474 (en) at 1280 | the same |
| Note on a locked form | 278 px wide at 360, 926 px at 1280, 14 px text | the same |

The browser reported two unnamed error events on each run, before and after alike. I did not look for their cause.

## To look at in a browser

With a real API. Needed: a partner with the organizations A and B, a script of all organizations ("Disk cleanup"), a script of A, and a built-in script.

1. Partner user with access to A and B only and `scripts:write`; header on all organizations. Scripts, row menu of "Disk cleanup", **Duplicate script**: the window asks, with A and B only. Choose B, then **Duplicate**: the copy opens and belongs to B.
2. The same user opens "Disk cleanup" and clicks **Duplicate**: the same window.
3. The same user opens the built-in script by its address (`/scripts/<id>`) and clicks **Duplicate**: the same window.
4. Header on A, then step 1 again: A is chosen already.
5. The same user duplicates the script of A: nothing is asked, and the copy belongs to A.
6. Partner user with access to A only duplicates "Disk cleanup": nothing is asked, and the copy belongs to A.
7. Partner administrator with all organizations duplicates "Disk cleanup": nothing is asked, and the copy is partner-wide.
8. User of step 1, Scripts: the box of "Disk cleanup" is off and says why; "select all" takes only the script of A.
9. Technician without `scripts:write` is signed in. An administrator adds it to the role. The technician reloads the page of the script of A: after a moment the note goes and Save is there.
10. In the developer tools block `/users/me`, take `permissions` out of the user in the local storage entry `breeze-auth`, and reload the page of a script: after about 5 seconds **Test run** and Save are there.
11. With a screen reader: the window of step 1 is read with its title and its sentence, and the choice as "Copy into".

## Decisions for the owner

1. **Should the page of a run offer Duplicate?** Recommendation: no. The name of the script leads to its page, which has it.
2. **Should a copy of a built-in script be able to go to all organizations?** Recommendation: leave it, since the library import does that. It would need a change of the API.

## Lines for files of others

`D/features/ai-tools.mdx`, line 152, the row `sensitive_data`. `apps/api/src/services/mcpGuidancePromptTools.test.ts` is red on the base branch as well: it expects the whole reference in one piece, and the row closes the code mark before the remark in brackets. Move that mark to the end of the cell, so that the row ends like this, then build the index again:

```
timezone: "UTC" } (the schedule fields start no scan: scheduled scans run only from the policies of the Sensitive Data page)` |
```

## Release note

- **Scripts:** Duplicate now asks for the organization first when the copy cannot have the owner of the original, for example when you duplicate a built-in script. Before, the copy was refused.
- **Scripts:** partner-wide scripts that you may not change can no longer be ticked in the list, and the box says why.
- **Scripts:** a permission given to you after you signed in now counts as soon as you open or reload the page of a script.

## Pull request text

**fix(web): a copy of a script asks for its organization first**

Refs #14905

**Duplicate asks first.** Duplicating a partner-wide script without access to all organizations, or a built-in script as a partner user with several organizations, sent a request that the server refused. Duplicate now asks for the organization before it sends anything, from the row menu and from the page of a script. The choice is the one of the library import, now a shared part (`ScriptTargetField`). The organization of the header is chosen already, and a partner user with one organization is not asked. The window stays open while the copy is made and after a refusal.

**Ticks.** Scripts that a person may not change cannot be ticked in the list, with the reason on the box. Change category and Delete are all that the bar offers, and the server refuses both for them.

**Rights on the script page.**
- The account is read again once for each page view when a right is missing, so a right given after sign-in is seen without signing in again.
- The test run is offered when the permissions could not be read, as Save is.

**Shared parts.** The note on a locked script is `ReadOnlyNote`, which now takes a text and has `role="note"`. The script form no longer focuses the button of the variable menu a second time.

**Documentation.** "Duplicating a script" says what is asked and when. Nothing changes about who may do what, and nothing in the API changes except the built index of the documentation.
