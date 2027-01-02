# The timer keeps what was typed, and small panels close alike

Branch `fix/timer-windows-and-small-panels`, from `origin/fix/shared-parts-joined-68` (2fed5f93e3). No pull request was opened. No API, no migration, no setting.

| # | Point | Result |
|---|---|---|
| 1 | The window that stops the running timer keeps its text | **fixed now** |
| 2 | Two amber questions over each other | **fixed now for three** (`DismissFindingsDialog`, `AgentCircuitNotice`, `DelegateToOperatorButton`); **two left** as `Dialog`, because each is red in one of its two forms (`CisRemediationDecision`: reject; `EdrActionButtons`: isolate) |
| 3 | `AddPackageModal`: the package is saved, its version is not | **fixed now**, a question of its own in 8 languages |
| 4 | `ContractDeliverablesSection`: Escape while it saves | **fixed now** |
| 5 | Help is a page in a frame | **fixed now**, all 12 use `useClickOutside`; none had to stay |
| 6 | `QuickSupportPage` draws a window by hand | **fixed now**, a `Dialog` that also asks about a typed label |
| 7 | Back closes a drawer on a phone | **fixed now**, all six cases proved in Chromium |
| 8 | Documentation, rule 14 | the sentence about `ConfirmDialog` **was there already** (`docs/agents/ui-coherence.md`, rule 14); the line on `useClickOutside` is **new**, and the sentence after the first now names `variant="neutral"` |

## Deviations

1. **Point 1, signing out does not ask.** The text goes at sign-out, as decided. The header asks about typed text of a page before it signs out, but not about this one. See decision 2.
2. **Point 1, a note saved elsewhere meanwhile** stands before the kept text when the window opens again, each on its own line, so that neither replaces the other.
3. **Point 5, `useClickOutside` has a new option** `{ press: 'pointerdown' }`. `AuditCorrectionMark`, `TenantVariableMenu` and `TopologySiteNotes` listened for that on purpose (a tap on plain text on iOS, a map that keeps its presses).
4. **Point 7, a drawer whose page already adds an entry gets no second one.** Lists that keep their open row in the address (`useEdrList`, `useDeviceDetails`, `useInstanceAddress`, `AdminAuditPage`, AI conversations) mark it with `…Opened`; a test holds that name. An entry that a page has just added by writing the hash becomes that of the drawer.
5. **Point 7, what stays different:**
   - Open a drawer by its address, follow a link in it, press Back: the drawer opens again and adds its entry, so Forward to the linked page is gone. Only below `sm`.
   - In a browser without the Navigation API, a page that adds an entry by writing the hash leaves one Back that changes nothing on the screen. Measured with that API switched off; no page is a trap.
   - After a full page load, Back pressed again before the page is alive is not heard by the drawer yet.

6. **A test outside the named files was changed:** `components/tickets/TicketTimeBilling.timer.test.tsx` draws the header's widget with a made-up store; that store got a `subscribe`.

## Seen red, before the change

| Point | Red |
|---|---|
| 1 | 5 tests (kept after Cancel; after Escape and a page without a header; a note from elsewhere; asks only when the page goes for good; the list of windows) |
| 2 | 1 (the icon was there) |
| 3 | 1 (the old words) |
| 4 | 1 (the window closed) |
| 5 | 17 of 26 (press into a frame, Escape inside a dialog, the test for hand-made listeners) |
| 6 | 3 |
| 7 | 5 of the first 10; for the traps on closing, 4 more (a page that writes its address with a state, a page put back by the browser, a stopped load) against the version before the review |

## Checks

- **Web tests: 1,744 of the 3,923 test files** ran: every test of each changed folder, of `src/hooks` and `src/lib`, every test that reads the source from disk, and those of the components with a drawer. 30,981 tests passed, 7 failed in 4 files.
  - Two files failed because of this branch and are repaired: `no-wipe-history-state.test.ts` and `TicketTimeBilling.timer.test.tsx`. After that the touched tests ran again (11 files), not the whole set.
  - Two files fail in the same way on the starting commit and are not touched: `components/scripts/ScriptForm.manyOrganizations.test.tsx` (3 tests) and `components/settings/UserList.test.tsx` (1 test, "the organizations a member reaches open their records").
- `npx astro check`: 7,508 files, 0 errors, 0 warnings.
- `eslint` on the changed files: clean.
- `pnpm pre-pr`, on the last commit: 73 passed, 0 failed, 0 skipped.
- API tests, contract and integration suites: not run, no route or service is changed.

**In the browser** (the built application, answers of the API made up, Chromium at 390 px unless said otherwise):

| Case | Result |
|---|---|
| open, Back, Back | closed, same page kept alive; then the page before |
| open, close, Back; also Forward after closing | the page before; Forward changes nothing |
| open, press a link inside, Back, Back | the linked page takes the place of the drawer's entry |
| opened from an address with `#`, then Back or the close button | closed and out of the address; the next Back leaves |
| two drawers | the upper one, the lower one, the page |
| reload while open, with and without the drawer in the address | open with its entry, or gone together with its entry |
| typed text, Back, "keep", Back, "discard", Back | asks each time; then the page before |
| typed text, a link, Stay, Back | stays, then asks |
| contact verification on an organization, Back and the close button | no trap: this page writes its address on closing and was one in a first version |
| 1280 px | the history is not touched |
| timer: Cancel; a link; reload | text there; text there; the browser asks. Nothing typed: nothing asked |
| "Columns" open, a press into Help | closes |

Once, in about 100 openings, a page threw React error 424 while it was left during loading. It did not come again in 12 runs of the same steps and 32 quick changes between pages, and the drawer had not been opened on that page. Cause not found.

**Review:** one round by a second reader. It found a second trap (the jobs of `PatchesPage`), a state that could stay after a load that the browser took over, two steps back at once, a question about text that is already gone when a session ends, and one Back without effect. All repaired. Two were left: see "for files of others" 6 and the list below, step 5.

## To look at in a browser

1. **Timer.** A running timer. Press the clock's stop button, type, Cancel, open again. Then change the organization and open again.
2. **Timer, two people.** As 1, then sign out and sign in as somebody else on the same tab, who has a running timer too: no text.
3. **A phone with Android Chrome and one with iOS Safari.** Alerts, press an alert, press Back (also the swipe). Was only measured in Chromium on a computer.
4. **A phone, the jobs on Patches** (a partner with at least one patch job): open a job, Back, Back.
5. **A phone, Android Chrome.** Settings, Ticketing, Templates, New canned response: type, Back, then Back again without touching the question. Chrome may pass over an entry that was added without a touch.
6. **Quick Support, New session:** the focus is in the label; Escape closes; with a label typed it asks.
7. **Software library, Add package** with an installer that the server refuses: after the package was created, close the window and read the question. Also in German.
8. **Fleet findings, Dismiss:** type a note, Escape: the amber question looks different from the window under it.
9. **Help open beside** the filter for columns, a menu with `…` and a fact in a record: press into Help.

## Decisions for the owner

1. **`CisRemediationDecision` and `EdrActionButtons`.** Leave them as `Dialog` (recommended: one window that looks the same for both answers), or use `variant={approved ? 'neutral' : 'destructive'}`.
2. **Sign out with typed text at the timer.** Recommended: ask, as for every other typed text; the lines are below.

## For files of others

1. `components/billing/quotes/QuoteActions.tsx` (about 365), `QuoteLineRows.tsx` (about 865) and `components/billing/shared/OrgCombobox.tsx` (about 246): replace the `mousedown` effect by `useClickOutside(open, ref, close);` and take the file out of `LISTENS` in `lib/__tests__/no-handmade-click-outside.test.ts`.
2. `components/billing/quotes/QuoteEditor.tsx` (about 422): the same; its Escape listener on `document` also needs `event.preventDefault(); event.stopPropagation();`.
3. `components/onboarding/OnboardingTour.tsx` (about 98): the same as 1.
4. `components/remote/FileManager.tsx` (about 968) closes its menu on `click` on `document`. The new test does not see that event, and a press into Help leaves the menu open.
5. `apps/web/DESIGN.md` (about 478, "Confirm dialog"), add: "`neutral` has no icon and the normal main button: for a question with a text field, so that it can be told apart from the amber question about discarding that text."
6. `components/devices/AddDeviceModal.tsx` (about 778) downloads through `window.location.href = …`. While text waits at the timer, the browser asks before that download, as it does today with typed text on any page. An `<a download>` avoids it.
7. For decision 2, `components/layout/Header.tsx`, at the start of `handleSignOut`: ask with a `ConfirmDialog` when `hasStopDraft()` of `lib/timerStopDraft.ts` is true.

## Release note

- The window that stops your timer keeps what you typed. Close it, go to another page or change the organization: the text is there when you open it again. It is gone once the timer is stopped or you sign out.
- On a phone, Back closes a drawer that covers the page instead of leaving the page.
- Menus and small panels close when you press into Help beside them, and Escape closes only the panel and not the window around it.
- When a package was added to the software library but its first version failed, the window now says so.

## Pull request text

**fix(web): the timer keeps what was typed, and small panels close alike**

Refs #14905

- The window that stops the running timer keeps its text and "Billable" for this timer and this person, in memory. It goes with the timer and at sign-out. Only a full page load asks.
- `ConfirmDialog` has a third variant, `neutral`: no icon, the normal main button. Three questions with a text field use it and can be told apart from the amber question about discarding the text.
- `AddPackageModal` has a question of its own for a package whose first version failed, in all 8 languages.
- The window for a new deliverable stays open while it saves.
- Twelve panels use `useClickOutside` and so close on a press into Help. Escape closes only the panel and gives the focus back. `no-handmade-click-outside.test.ts` finds a new listener written by hand.
- The window for a new Quick Support session is a `Dialog`.
- Below `sm`, each open drawer has one entry in the history, and Back presses its close button (`components/shared/drawerBack.ts`). Closing it in another way takes the entry away again.
- No setting is added or moved.

**Door:** two-way. **Blast radius:** every drawer on a phone, and the small panels named above. **Type:** bug fix.

**Checked:** `pnpm pre-pr` (73 passed), `astro check` without errors, 1,744 web test files. `ScriptForm.manyOrganizations.test.tsx` and `UserList.test.tsx` fail on the base branch too. Back was measured in Chromium at 390 px, not on a real phone.
