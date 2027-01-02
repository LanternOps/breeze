# Keyboard and screen reader: scans, recommendations and detection rules

Branch `fix/keys-security-pages`, based on `origin/fix/shared-parts-joined-38` (merged in once, as told). No pull request is open.

| Point | Place | Result |
|---|---|---|
| S13 | `security/SecurityScanManager.tsx` | **Fixed now.** "Single select" and "Multi select" are a group named "Number of devices"; `aria-pressed` says which one is pressed. |
| S18 | `security/detectionRules/RuleTestPanel.tsx` | **Fixed now.** The result is a `role="status"` and a failed test a `role="alert"`; both are in the page before their text. Run keeps the focus while the test runs and after it. |
| S23 | `security/usePromotion.tsx` | **Fixed now.** "Promote to incident: “threat” on device" and "Open incident: “threat” on device". |
| S25, pager | `security/RecommendationsPage.tsx` | **Fixed now.** The shared `ListPager` with `busy` is in place of the page's own two buttons: the focus stays, and the range ("51–100 of 120") is read out once. |
| S25, Refresh | `security/SecurityPageHeader.tsx` | **Was fixed already** in the new base (`aria-disabled` with a guard, and its test). Nothing changed here. |

## Deviations

1. **The pager of the recommendations looks different.** It has First, Previous, page numbers, Next, Last and "51–100 of 120" in place of "Page 2 of 3", as the other lists have. The texts `previous`, `next` and `pageOf` of `securityRecommendationsPage` had no use left and are gone in all 8 languages.
2. **The range is read out when the page is asked for**, not when its rows arrive. That is how the shared pager works in every list. When the read fails, it changes to "Page 2" and the error is read out.
3. **The result of a rule test is laid out a little differently.** The card holds what is read out: file name, version, and "No rules matched." or the new "2 rules matched." Size, digest and duration stand below it, outside the region, so that nobody has to hear a digest.
4. **Choosing another file ends a running rule test** (found in the review). Before, the answer about the former file could appear beside the new one, and an error does not name its file. The server stops the scan when the request ends; a new test started at once can meet "Another test is running".
5. **What replaces "Promote to incident" takes its focus** (found in the review): the link to the incident, or "Already promoted". Before, the focus was on no control. Whoever has moved on stays where they are.
6. The request of a promotion is now also built when the row is drawn, for the name. All three callers only put together a small object there; what has to be read from the server is still read after the question.

## Checks

- Web tests: **325 of 326 files passed** (7,433 tests passed, 1 failed, 1 todo): the whole folder `components/security`, `src/locales`, `src/lib/i18n`, and every web test that reads the source from disk (226 files by search). The one red test is `src/lib/i18n/keyUsage.test.ts`; it names only `Pax8OrderBuilder.tsx`, which is as in the base (see "Lines for files of others").
- `npx astro check` in `apps/web`: 7,174 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: **80 passed, 1 failed.** The failure is `golangci-lint`: the header `pcap.h` (package `libpcap-dev`) is not on this machine. No Go file is changed here, so the Go lint says nothing about this branch; CI runs it.
- API tests, contract tests and integration tests: not run, because nothing under `apps/api` is changed.

Seen red before the change, for the right reason:
- pager: no range in a status, and a second press while a page was being read asked for the page after it;
- the buttons of the scan manager: no named group;
- rule test: no status region in the page (the new tests stopped there, so the lost focus of Run was not seen red by itself);
- promotion: no `aria-label` on button or link; with the hand-over of the focus switched off, its two tests fail;
- Refresh: its test was red on the old base and is green with the fix of the new base.
- Not seen red by itself: "another file ends the running test" was written together with its fix.

One reviewer read the difference, one round. Fixed from it: the late answer, the lost focus after a promotion, and a Run button that could be reached but said nothing without a file. The rest is under "Decisions" and "Lines for files of others".

## To look at in a browser

Nothing was looked at in a browser.

1. `/security/recommendations` with more than 50 recommendations (the list is paged by 50): Tab to "Next page", press Enter to the last page. The focus ring stays on the button and a screen reader says the range once. Also at 375 px wide: the pager wraps.
2. The same page: press Refresh with Enter. The focus stays and the icon turns.
3. `/security/scans`, as a user who may start scans: Tab to "Single select" and press Enter. A screen reader says the group, and "pressed".
4. `/security/detection-rules`, a rule set with one enabled rule and two small files, one that matches and one that does not: run both tests. The summary is read out, the digest is not. Then a set whose rule does not compile: the error is read out at once.
5. The same page: look at the card of the result with the line of size and digest below it, in light and dark.
6. `/security/edr` with two open findings: each "Promote to incident" names its threat and device. Create one by keyboard; the focus is then on "Open incident". Repeat at 375 px, where the rows are cards.

## Decisions for the owner

1. **"Reopen", "Mark complete" and "Dismiss" of the recommendations** also sound alike in every card, and a second press sends the request twice. They are in none of the four points, so they are as they were. Recommendation: one small follow-up for names (title and organization), a guard, and the focus after the card has gone.
2. **"Start scan" in the scan manager** still switches itself off under the focus while it sends, and its error is not in a live region. Also in none of the points. Recommendation: the same follow-up.
3. **The pager goes when a list shrinks to one page** while "Next" has the focus; the focus is then on no control. Rare. Recommendation: leave it.

## Lines for files of others

- `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`: the base has one red test, `src/lib/i18n/keyUsage.test.ts` ("dynamic translation key requires /* i18n-dynamic */"). The line should read
  `showToast({ type: 'warning', message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown') });`
- `apps/web/src/components/security/S1ThreatList.tsx`, about line 118 to 132: the other actions of a row have no threat and device in their names. They can take an `aria-label` as in `usePromotion.tsx`.
- Documentation: nothing to change. No label that it names has changed.

## Release note

Security pages are easier to use with the keyboard and a screen reader. Paging through recommendations keeps your place and reads out which rows are shown, the result of a detection rule test is announced, the scan page says whether one or several devices can be chosen, and "Promote to incident" names the threat and the device.

## Pull request text

**Title:** fix(web): keyboard and screen reader on scans, recommendations and detection rules

**Body:**

## Summary

- The recommendations use the shared pager: the pressed button keeps the focus, and the rows shown are read out.
- The result of a detection rule test is a status and a failed test an alert. Run keeps the focus, and choosing another file ends the running test.
- "Single select" and "Multi select" on the scans page are a named group that says which one is pressed.
- "Promote to incident" and "Open incident" name the threat and the device, and the link that replaces the button takes its focus.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** four security pages in the web console

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, with real key presses
- [ ] Manual testing: not done in a browser

## Checklist

- [x] UI coherence: `/security/recommendations` is a list. It now uses the shared `ListPager`, and one hand-written pager is gone. No hand-written table, overlay, tab strip, search box or formatter is added.
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)
