# Keyboard and screen reader: platform administration

Branch `fix/keys-admin`, from `origin/fix/shared-parts-joined-24`. Web only: no API, no migration. No pull request is open.

| Point | Place | State |
|---|---|---|
| S18 result not announced | `admin/LlmProviderCatalog.tsx`, verification | **fixed now** |
| S18 result not announced | `admin/system/ConnectionsTab.tsx`, "Check now" | **fixed now** (two limits, see Deviations 1 and 2) |
| S19 question opens unnoticed | `admin/AiModels.tsx`, price question | **fixed now** |
| S21 focus not given back | `admin/PreviewFeatureDialogs.tsx` | **fixed now**; one path needs another file (see "Lines for files of others" 1) |
| S23 buttons without their object | `admin/OrgConnectedAppsPage.tsx` | **fixed now** |
| S23 buttons without their object | `admin/UserDevicesPage.tsx` | **fixed now** |

No point was fixed already, and none was left out. The other places that S18, S19, S21 and S23 name were not touched.

## What changed

- **Provider verification.** Two regions, `status` for a passed result and `alert` for a failed one, are in the window before the result comes. Each step says "Passed" or "Failed" in words. "Run verification" is `aria-disabled` with the guard in its handler, so the focus stays on it while the check runs and after it.
- **Check now.** Each of the two cards has a `status` region from the start. What it reads begins with the name of the connection (for screen readers only), because one press fills both cards. The last result goes when a new check starts: the same words would not be read again otherwise, and an old result no longer stands beside a failed check. The button keeps the focus.
- **Price question.** It is a `ConfirmDialog` over the drawer, and starts on "Go back". Its texts, the prices it lists, the limit of 10 times and the request are the same. Save is `aria-disabled` with the guard that was there, so it can take the focus back. After a save the focus goes to the page's heading while the table is read again (`useFocusAfterAction`, as in the provider catalog); before, it was on the body.
- **Preview features.** The reason gets the focus in an effect in place of `autoFocus`, as `admin/ReasonDialog.tsx` explains.
- **Names.** "Block org-wide: <app>", "Unblock: <app>", "Block this device: <phone>". Where two apps have one name, or two phones are of one model, the client ID or the install ID follows in brackets; both are on the page already.
- Three new texts in `admin`, in all 8 languages. None is equal to English, so no count in `translationCoverage.test.ts` changed. The words "Passed" and "Failed" were there.

## Deviations

1. "Check now" reads a connection that is not reachable as `status`, not as `alert`. One press brings two results at the same moment, and an `alert` for one can cut off the other. The failure is in words.
2. Not solved: when Refresh is pressed, or "problems only" is changed, while "Check now" runs, the cards are drawn again, and a result that is already in them may not be read. It is visible. Solving it needs the page to keep its cards while it reads, which is a change of its own.
3. The price question has the look of every `ConfirmDialog` now, not the amber box. Its test id `ai-models-price-confirm-back` is gone; nothing in `e2e-tests` used it.
4. Seen in these files, outside the findings, not changed: "Check now" has the same name on both cards; "Run verification", "Activate", "List" and "Delist" in the provider catalog and "Edit" in the model table do not name their object; Refresh on the model page is `disabled` while it runs and loses the focus.

## Checks

All on commit `9c1f941613`, the last of the branch.

- `src/components/admin` (with `system`): 31 of 31 files, 680 of 680 tests.
- Every web test that reads the source from disk, and all tests of the languages: 225 of 225 files, 5091 tests passed, 1 is a `todo`.
- `npx astro check`: 6991 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 71 passed, 0 failed, 0 skipped.
- API, contract and integration tests: not run, since nothing under `apps/api` changed.
- One reviewer read the difference: no blocking defect. Its points are Deviations 1, 2 and 4 and "Lines for files of others" 1 and 2; no code changed after it.

## Seen red

Each new test was run before the change and failed for the reason it is about:

- Verification (4 tests): no `status`, no `alert`, and the focus on the body after the press.
- Check now (2 tests): no region in the card, and the focus lost.
- Price question (4 tests): no dialog with that name; after a save the focus was not on the heading. Without the `keepFocus()` line only the heading test fails.
- Preview features (3 tests, each for on and off): the focus did not go back to the switch.
- Names: no button with the name of its object; two rows had equal names.

The tests of the same pages that looked for the old button names were changed to the new ones (`adminActionRequests`, `adminReads`, `adminWindows`).

## To look at in a browser

Not done: no browser was used.

1. `/admin/llm-provider-catalog`, a screen reader on. Data: a provider with one revision and one model, and a key that is refused. Open the revision, run the verification with Enter. Expected: "Failed" and the steps with their words are read once, and the focus is on "Run verification".
2. The same with a key that works. Expected: "Passed" and the steps are read once.
3. `/admin/system`, Connections. Data: both Microsoft 365 executors set up, one of them stopped. Press "Check now" twice. Expected: both results are read with the name of the connection, both times.
4. `/admin/ai-models`. Data: a model with a price. Change the price to more than 10 times, press Save with Enter. Expected: the question is over the drawer with the focus on "Go back"; Escape closes the question alone. Listen whether the prices are read or only the title (see "Lines for files of others" 2).
5. The same at 375 px wide, with all 8 prices cleared (standard and fast prices filled before). Expected: the list scrolls and both buttons stay visible.
6. `/admin/preview-features`. Data: a partner, and a feature that can be switched on for it. Open the window from the switch with Space, close it with Escape; then switch on with a reason. Expected: the focus is on the switch both times.
7. `/admin/connected-apps` and `/admin/users/<id>/devices`. Data: two apps; two phones of one model. Go through the buttons with Tab. Expected: each says what it blocks, and the two phones differ.

## Decisions for the owner

1. Shall an unreachable connection interrupt as an `alert`? **Recommendation: no**, for the reason in Deviation 1.
2. Shall the buttons in Deviation 4 name their object too? **Recommendation: yes**, with the next pass over these pages; it is the same small change.

## Lines for files of others

1. `admin/PreviewFeaturesAdmin.tsx`: when a feature that can no longer be previewed is switched off, its switch goes with the window and the focus falls to the body. The same when the partner is gone.

   ```tsx
   import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
   // beside the other refs
   const rootRef = useRef<HTMLDivElement>(null);
   const keepFocus = useFocusAfterAction(rootRef);
   // onToggle of the Switch: first line
   keepFocus();
   // the outer element of the page
   <div ref={rootRef} className="space-y-6 p-6">
   ```

2. `shared/Dialog.tsx` and `shared/ConfirmDialog.tsx`: a question does not tie its text to the window, so some screen readers may read only the title and the first button. This is so for every `ConfirmDialog`.

   ```tsx
   // Dialog: a new optional prop, set on the element with role="dialog"
   describedBy?: string;
   aria-describedby={describedBy}
   // ConfirmDialog
   const messageId = useId();
   <Dialog … describedBy={messageId}>
   <div id={messageId} className="mt-1 text-sm text-muted-foreground">{message}</div>
   ```

3. Documentation: nothing. `apps/docs` names none of the changed texts.

## Release note

Platform administration works better with the keyboard and a screen reader. The results of a provider verification and of a connection check are read out, and each verification step says whether it passed. The question about a large price change opens as a window of its own. Closing a preview feature window returns you to the switch you came from. Block and Unblock buttons name the app or the phone.

## Pull request text

fix(web): keyboard focus and read-out on the platform administration pages

**What a person notices**

- Provider catalog: the result of a verification is read out, and each step says "Passed" or "Failed" in words.
- System, Connections: the result of "Check now" is read out with the name of its connection. The last result goes when a new check starts.
- AI models: the question about a large price change is a window with the focus in it. What it asks and what it sends are the same.
- Preview features: closing the window gives the focus back to the switch.
- Connected apps and a user's devices: "Block" and "Unblock" name the app or the phone, with its ID where two are called the same.

**How**

The shared parts do the work: `ConfirmDialog`, `useFocusAfterAction`, live regions that are mounted before their text. Buttons that send a request are `aria-disabled` with a guard in place of `disabled`, so the focus stays on them. Three new texts in all 8 languages.

**Tests**

Real key presses, with a look at where the focus is afterwards; each was seen red first. No API change and no migration.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGR8pSzigSy2gkezhF
