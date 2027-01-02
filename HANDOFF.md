| Point | Result | Where |
|---|---|---|
| 1. False error message in the rule test | **Fixed now** | `detectionRules/ruleSetsApi.ts` |
| 2. Focus goes behind the open drawer | **Fixed now** | `usePromotion.tsx` |
| 3. Reopen, Mark complete, Dismiss | **Fixed now** | `RecommendationsPage.tsx`, 2 new texts in 8 languages |
| 4. Start scan | **Fixed now** (error and focus). The result was already read out, see deviation 1 | `SecurityScanManager.tsx` |
| 5. The pager that goes | **Fixed now** | `RecommendationsPage.tsx` |

Branch: `fix/security-lists-second-step`, from `origin/fix/shared-parts-joined-42`. One commit for each point, and two more after the review. No pull request was opened.

## Deviations

1. **Result of Start scan.** "N scans queued" is a toast, and the toaster keeps a `role="status"` region mounted while it is empty. So the result already stood in a region that was there before it. A second region would have read it out twice, so none was added; a test holds it at one. The error now has its own `role="alert"` region at its former place.
2. **Focus after a card has gone lands on the title of the next card, not on its first button.** On "Mark Complete" one more Enter would have acted on the next recommendation, without a question. When the last card goes, the focus goes to the heading of the empty state ("nothing to fix", or "no match").
3. **A card that stays** (the list is not filtered by status) gets the focus on its own title, because the pressed button is replaced by another one.
4. **The row of an organization takes one action at a time.** While "Mark complete" waits, "Dismiss" of the same row waits too. It ends when the list has been read again, not with the answer: until then the old button would still be there. After a failure it can be pressed again at once.
5. **The list of recommendations now has a limit of 30 seconds.** The buttons wait for that read, and it had no limit, so a read that hangs would have kept them off. After the limit the page says that it could not refresh.
6. **Point 1 goes a little further than the proposed line:** an ended test shows no message for any status, not only for status 0. Otherwise a 500 about the former file that arrives late would still show one. A timeout still shows its message.
7. **The heading of the list (point 5)** is the page's `h1`, "Security Recommendations". The list has no other heading, and none was added.

## Checks

All on the pushed state.

| Check | Result |
|---|---|
| `src/components/security/` and `src/lib/i18n/` (the folders that changed) | 118 of 118 files, 2,385 tests passed |
| Every web test that reads the source from disk | 226 of 226 files, 5,284 tests passed, 1 todo |
| `npx astro check` | 7,162 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 78 of 79 steps passed in the full run. The Go lint failed, because the machine lacked the `pcap.h` header. With `libpcap-dev` installed that step was repeated alone: 0 issues |

Not run, because nothing under `apps/api` changed: API tests, contract tests, integration tests. Not done: nothing was looked at in a browser.

## Seen red

Each test failed before its change, for the reason named.

| Point | What was seen |
|---|---|
| 1 | `showToast` was called once after another file was chosen. The `fetch` of the test obeys the signal. The test for the timeout was green before and after |
| 2 | The link in the row behind the drawer had the focus (new incident, and 409) |
| 3 | No `aria-label`; the button was not `aria-disabled` while it waited; the focus was on `body` after the card had gone, and after the button of one organization was replaced |
| 4 | The button was `disabled` while it sent; there was no region before the error |
| 5 | The focus was on `body` after the pager had gone |
| Review | A late 500 showed a toast; a second mouse press on Next lost the focus; a list read that hangs kept the button off |

The reviewer read the finished difference once and found these last three. All three are fixed.

Existing tests changed: three places in `RecommendationsPage.test.tsx` look for the new names of the buttons ("Dismiss: …" in place of "Dismiss").

## To look at in a browser

1. `/security/edr`, with one open finding without an incident, as a person with `alerts:write`. Open the finding, press "Promote to incident" in the drawer with Enter, confirm. The focus is on "Open incident" in the drawer, Tab stays in the drawer, Escape closes it.
2. The same with a finding that has an incident the page does not know of (promote it in a second window first). The focus is on the text "already promoted" in the drawer.
3. `/security/recommendations`, all organizations in view, at least two open recommendations, filter "Open", with a screen reader. Each button names the recommendation and the organization. Press "Mark Complete" with Enter: the card goes, the title of the next card has the focus and a visible outline.
4. The same with only one card left: the focus is on the heading of the empty state.
5. The same page with one organization chosen: the names no longer hold the organization.
6. The same page with a slow network (throttled): press "Dismiss" twice quickly. One request is sent, and the button looks off until the list is read again.
7. `/security/recommendations`, filter "Open", with 51 open recommendations. Focus "Next", complete one of them in a second window so that 50 are left, press Enter. The pager goes, and the page heading has the focus.
8. `/security/scans`, one online device chosen, as a person with `devices:execute`. Press "Start scan" with Enter on a slow network: the focus stays on the button, and "1 scan queued" is read out once.
9. The same with the network switched off in the browser: the error is read out. At 360 px the error stands above the form, so look whether it can be seen from the button.
10. The rule test of a detection rule set, with a file whose test takes some seconds. Run it, choose another file meanwhile: no error message.

## Decisions for the owner

1. **The error of Start scan stands at the top of the page, far from the button on a small screen.** Recommendation: move it under the button in a later change. It was left at its place, because only the reading out was asked for.
2. **A read through `useRead` has no time limit**, on any page, because its signal replaces the 30 seconds of `fetchWithAuth`. Recommendation: give `useRead` itself a limit, in a change of its own. Here only the list of recommendations got one.

## Lines for files of others

None. No documentation describes these controls in a way that is now wrong.

## Release note

Recommendations, scans and rule tests are easier to use with a keyboard and a screen reader. The buttons of a recommendation say which recommendation and organization they are for, and a second press no longer sends the request twice. After a finding is promoted to an incident, the focus stays in the open drawer. "Start scan" keeps the focus, and its errors are read out. Choosing another file during a rule test no longer shows a false error.

## Pull request text

**Title:** fix(web): recommendations, scans and rule tests: no false error, and the focus stays in the open window

**Body:**

## Summary

- Choosing another file during a rule test no longer shows "The test did not finish". A timeout still does.
- After "Promote to incident" in the drawer of a finding, the focus stays in the drawer. It went to the same action in the row behind it, so Escape and Tab no longer worked in the drawer.
- "Reopen", "Mark Complete" and "Dismiss" name the recommendation, and the organization when several are in view. A second press sends nothing until the list shows what the first one did. When the card goes, the focus goes to the title of the next card or to the heading.
- "Start scan" keeps the focus while it sends, and its error is read out.
- When the pager of the recommendations goes, the focus goes to the heading.
- The list of recommendations is read for at most 30 seconds, because its buttons wait for it.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** recommendations, scans, EDR promotion and the rule test in the web console

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: 118 files of the changed folders, 226 files that read the source from disk, `astro check`, `pnpm pre-pr`
- [x] Added new tests, each seen red first
- [ ] Manual testing: not done; the steps are in the handoff

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Pages and lists: no new page type. Shared parts used: `useListFocus`, `useFocusAfterAction`, `StateRegion`, `ListPager`, `Drawer`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCYrYoAfq6c5qsWP4N
