| Point | State |
|---|---|
| 1. The core gets what the other two have | fixed now |
| 2. `useLostAnswer` a thin part over the core | fixed now |
| 3. The policies use it too | fixed now |
| 4. One notice | fixed now |
| 5. One group of words | fixed now |
| 6. Text changed after "not in the list yet" | fixed now |
| 7. A window that stays although the thing is done | `SaveProposalToLibraryDialog` fixed now; `OccurrenceDrawer`: left (another worker has it), the lines are below |
| 8. Documentation for developers | fixed now |

Branch: `fix/one-way-for-lost-answers`, made from `origin/fix/shared-parts-joined-68` (`2fed5f93e3`). Commits in the order 1, 2, 4, 3, 5, 6, 7, 8, then one commit with what the review found and one for a test that lists the keys. No API route, no migration, no pull request.

## What each set handled, before and now

Before (at `2fed5f93e3`):

| Case | tickets (core) | other pages (`useLostAnswer`) | policies |
|---|---|---|---|
| lost at once (before the server) | two looks, 3 s apart; then the caller says it | two looks; "not in the list yet" stays in the form | one look; "was not created / not saved" |
| late answer of a check after the form is gone | ignored (`gone`) | ignored | ignored (null) |
| offline / the check fails | `unread`; again when online, on return, by Retry; no timer | the same, and every 15 s; quiet | online, return, Retry; no timer; each repeat changes the notice |
| window in the background | online reads; no timer | nothing is read until it is visible | online reads; no timer |
| signed out | the check ends, nobody hears of it | goes on; the closing message with the name can show after sign-out | goes on |
| refused read (403, 404) | ends; button free, "not known" stays | read as "could not be read": repeated for ever, button held for ever | every 4xx ends it, also 429 |
| closed while not known | caller decides (`gone`) | says so once, list read again | page reads the policy again; the header offers the check |
| second press while checking | caller holds the button | held with the reason | held with the reason |
| second press after "not there" | sends at once (a reply looks first) | looks once more, then sends | create: looks once more; feature: reads first; details: sends the same values |
| two lost answers | a reply: both; else the last | all are looked for | one |
| a colleague's entry | ids known before the press, same content | `createdBy`, same content | `createdBy`, owner, no feature yet |
| slack for the clock | 2 s | 30 s | 2 s |
| text changed after "not there" | not handled | **lost when the first entry is found** | fields locked; a changed create is not compared |

Now there is one core (`lib/outcomeCheck.ts`, `hooks/useOutcomeCheck.ts`), so one column, and what the callers still decide:

| Case | the core, for all | what differs by page |
|---|---|---|
| lost at once (before the server) | looks twice, then "not in the list yet" stays with Retry | policies look once and say what is stored; the ticket pages say it in a message |
| late answer of a check after the form is gone | ignored | – |
| offline / the check fails | read again when online, on return to the window, by Retry, and every 15 s; repeats by the clock are silent | – |
| window in the background | no repeat by the clock until it is visible; online reads | – |
| signed out | ends; no message and no name after it | – |
| refused read (4xx, but not 401, 408, 425, 429) | ends; the button is free, and the page says that it stays unknown | – |
| closed while not known | says so once and has the list read again | the ticket pages and the policies decide themselves, as before |
| second press while checking | does nothing; the button is held with the reason (`heldBy`) | ticket pages keep their own markup for it |
| second press after "not there" | looks once more, then sends | policies: details send the same values again; a feature is compared with what is stored first |
| two lost answers | all are looked for, the newest first | policies: one at a time |
| a colleague's entry | maker, the time of the press, and what was sent (`holds`) | tickets: ids known before the press; policies: owner, and no feature yet |
| slack for the clock | 30 s, one constant | – |
| text changed after "not there" | the form stays, says what was saved, and keeps the change | tickets and policies: not handled, as before (see decisions) |

Nothing got weaker that the tests or the review could see. Two things are wider on purpose: the slack of the tickets and the policies went from 2 s to 30 s, and for both the content is compared as well.

## Deviations

- **The slack is 30 seconds.** A row has the time of the database, and the `Date` header has the time of the API in whole seconds. Too little slack misses the entry, and the next press makes a second one. Too much can only take an entry with the same content of the same person from half a minute before. Logged time of that kind is excluded by its id.
- Repeats by the clock (every 15 s) do not change the notice, so a screen reader does not hear it again each time. Retry stands there all the time.
- The ticket pages keep their own `aria-disabled` markup; only the check under it changed.
- Policies: 429 is no refusal any more and is read again. The special lines "Looking for the policy" and "The buttons here wait" are gone; the general lines stand there.
- Policies: after a refused check of a new policy the next press with the same content still looks first. That is stricter than the core, and was so before.
- Words that said "was not …" and were not in the brief were changed by the same rule: `policies … lostAnswer.removeDiffers`, `tickets … createTicketPage.notInList`, `ticketTimeBilling.toast.notSaved`. `tickets … resolve.notResolved` ("the ticket is not resolved") is left: it says what was read.
- Point 6, by form: sites, webhooks, deliverables and catalog items: the next Save changes the entry that was found. API keys, enrollment keys and invitations cannot be changed from the form: it says that the next one is another one. Maintenance: starting again applies the change. Each has "Close without my change", which does what an answer would have done.
- Deliverables: cadence and first due date cannot be changed later. When one of them differs, the form says that another one needs a different name, because the server refuses the same name.
- Sites, webhooks, deliverables, keys and catalog items now count as found only when they hold what was sent. Only fields are compared that the server stores as they come.
- Point 7: the window also looks by itself at once after the lost answer, not only at the second Save.
- Changed beside the files that the brief names: `settings/UsersPage.tsx` and `organizations/record/OrgUsersTab.tsx` (a refused read ends the check; both are users of the invitation part).

## Checks

The commands ran in `apps/web` unless said.

| Check | Result |
|---|---|
| Every test in the folders that changed (`components/{ai,configurationPolicies,deliverables,devices,organizations,settings,shared,tickets,webhooks}`, `hooks`, `lib`, `stores`) and every web test that reads the source from disk | 1906 files of 1906 ran: 1904 passed, 2 failed (34223 tests passed, 9 failed) |
| of these, `locales/scriptProposalKeys.test.ts` (8 tests) | the new words were missing in its list; fixed, and passes |
| of these, `settings/UserList.test.tsx` (1 test, "the organizations a member reaches open their records") | **still red, and not from this work**: it fails in the same way at the start of the branch (`2fed5f93e3`). Left alone. |
| After that fix: the list of keys, the window for a proposal, `lib/i18n` (translation coverage), `UserList` | 34 files: 33 passed, the one above failed |
| `npx astro check`, on the last commit | 0 errors, 0 warnings |
| `pnpm pre-pr` (from the root), on the last commit | 73 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no route and no service changed |

The large run was before the last commit, which only renames the five new keys of the proposal window and adds them to that list. One reviewer read the difference (10 findings; 9 fixed, the tenth in part: its rest is in the lines for `scriptProposals.ts`).

## Seen red

- Core (point 1): 6 of 16 tests of `outcomeCheck` and 2 of `findMade` before the change.
- Point 2: 2 tests of `useLostAnswer` (signed out; a refused read) with the old hook.
- Point 4: 2 of 3 tests of `OutcomeNotice` with the old one.
- Point 3: 2 of 15 tests of `PolicyDetailsForm` with the old hook.
- Point 5: words only; the tests that name them were changed with them, no new test.
- Point 6: 9 new tests red with that part of the hook switched off (the old behaviour), one or two for each of the 8 forms.
- Point 7: 8 of 8 new tests red with the old window.
- Review: 7 new tests red with the code from before the review.
- Point 8: documentation.

Nothing was measured in a browser.

## To look at in a browser

"Lose the answer" means: let the request reach the server and drop its answer (a proxy rule, or block the address right after the press). "Lose the request" means: block it before the press.

1. Settings, Sites, a partner with two organizations. Lose the request of a new site. The fields lock, the focus goes to Retry, then the notice says "not in the list yet". Retry stays in its place.
2. The same, then add a site with the same name and address through the API, change the name in the form and press Save. The form stays and says that the first was saved as it was sent. Press Save: one site, with the new name.
3. In step 2 choose another organization before the last Save: the line changes to "Saving now makes another one".
4. Webhooks: as step 2 with another address. Change the owner from organization to all organizations: the line changes at once.
5. Catalog, a new bundle with one component: lose the answer after changing a price. The drawer says that the components are not saved; "Close without my change" closes it.
6. A policy: lose the answer while saving a feature, and change the same feature in a second window. The message "somebody else changed it" still comes.
7. A policy, a new one: lose the answer of the first save. The line above the locked fields looks like the one on the other pages.
8. A device, maintenance mode, at 360 px width: the notice with Retry does not push the buttons out of the window.
9. A verified script proposal, "Save to library": lose the answer. The window closes, says that it is in the library, and the card shows it. With the server slowed down, press Save a second time: the same end.
10. Any of these with a screen reader: the first sentence is read once; a repeat every 15 seconds is not read; the end of the check is read.
11. Any of these: sign out while the notice stands. No message with the name of the entry comes afterwards.

## Decisions for the owner

1. **A new ticket or policy whose text was changed after "not in the list yet"** is not compared as in point 6; neither form loses the text, but a second entry can be made. Recommendation: leave it until somebody reports it.
2. **A list of people that may not be read any more**: the page then shows "no access" in place of the form. Recommendation: leave it.
3. **Maintenance with two lost answers that differ only in the reason**: the device list does not say the reason, so the first can be taken for the second. Recommendation: leave it; the length of the window is right either way.

## Lines for files of others

`apps/web/src/lib/api/scriptProposals.ts`: in both calls (`promoteScriptProposal`, `overrideSaveScriptProposal`), so that no error message comes before "it is in the library already":

```ts
suppressErrorToast: isUnknownOutcome, // import { isUnknownOutcome } from '@/lib/unknownOutcome'
```

For 409 and 403 the same is possible only when the window then shows the refusal itself; without it the person sees the refusal and then the success message.

`apps/web/src/components/ai/ScriptProposalApprovalCard.tsx`: nothing is needed; `onPromoted` reads the proposal again.

`apps/web/src/components/deliverables/OccurrenceDrawer.tsx`: after a lost answer a second press is refused, because the state has changed, and the form stays. In `run`:

```ts
const run = async (label: string, work: () => Promise<Occurrence>, isDone?: (row: Occurrence) => boolean) => {
  // … as today, and in `catch`, first:
  if (isDone && action && !(err instanceof ActionError && err.status === 401)) {
    const row = await listOccurrences(fetcher, orgId, deliverable.id, 24)
      .then((rows) => rows.find((item) => item.id === action.id), () => undefined);
    if (row && isDone(row)) {
      showToast({ type: 'success', message: t('toast.savedAlready') });
      applyResult(row);
      closeAction();
      return;
    }
  }
```

and in `submitAction` as the third argument of `save`/`run`: deliver `(row) => row.status === 'delivered'`, waive `(row) => row.status === 'waived'`, reschedule `(row) => row.dueAt === dueAt`. `showToast` has to be imported from `../shared/Toast`. Not tried. New key `deliverables:toast.savedAlready` in 8 languages ("It was saved already."). `runClientAction` shows its error first; with `suppressErrorToast` for a lost answer, `useOutcomeCheck` can look at once, as in `SaveProposalToLibraryDialog`.

`components/billing/shared/{useReadAgain,lostDraft}` (not touched): `useOutcomeCheck` has what they need: `check` with a question and `afterFailure`, `retry`, `leaveOpen`, and `press`/`begin` for several lost answers; `OutcomeNotice` takes what was typed as `children`.

Documentation for users: nothing.

## Release note

When a save gets no answer, every page now handles it the same way: it looks whether the entry was made, says what it found, and does not make a second one. If you change the form in the meantime, your change is kept.

## Pull request text

**fix(web): one way to handle a save without an answer**

Three sets of parts did the same work after a write without an answer, each with other gaps. They are one now.

- **One core.** `readUntilAnswered` and `useOutcomeCheck` look until it is known: again when the connection or the window comes back, and every 15 seconds while the window is visible. They end at a refused read and at a sign-out. `useLostAnswer` is a thin part over them, and the configuration policies use them in place of their own hook and notice.
- **One notice** with one place for Retry, and one group of words in 8 languages. A page says "not in the list yet", never "was not created": the server can still be at work.
- **No text is lost.** When a form was changed and the first entry turns up, the form stays open. Save then changes that entry where the form can do that.
- **No entry of somebody else.** An entry counts as found only when it holds what was sent.
- **"Save to library" closes** when the proposal is saved already.

How it was checked: tests for each case, each seen red before the change; the numbers are in the handoff.

No API change, no migration, no new setting.

Refs #14905
