## State
Finished. Nothing is running.

# Handoff: keyboard focus in Approvals

Branch `fix/keys-approvals`, from `origin/fix/shared-parts-joined-23`. No pull request is open.

| Point | Result | Where |
|---|---|---|
| T13: every decision in Approvals drops the focus, and all buttons have the same name | **fixed now** | `apps/web/src/components/approvals/ApprovalsInbox.tsx`, `CrossOrgBatchPanel.tsx`, `ApprovalMfaCodeField.tsx`, `locales/*/approvals.json` |

What holds now:

- After a decision the focus is on the **heading** of the next request (the last one when there is none after it). With none left it is on "No approvals waiting", or on "No approvals match your filters" when a filter hides the rest. This is so for Approve, Deny, a group, the panel across organizations, and "always allow".
- The buttons stay focusable while they decide and after a refusal (`aria-disabled` and a guard in each handler). A refused decision leaves the focus on the pressed button.
- "Approve all" does not keep the focus when new requests came into the group while it was being decided.
- A request that somebody else settled hands the focus to the next one, and the page says "This request is no longer waiting for your decision."
- Names: "Approve: <action>, <device>, <organization>", the same for Deny, Confirm denial and "Approve and always allow"; "Approve all (2): <tool>, <organization>" for a group.
- The heading that takes the focus is described by its organization and its device.

## Deviations

1. **A decided request leaves the list at once**, and the list is read again behind it. Before, it waited for that read; if the read failed, the decided card stayed there with a working Approve. "Always allow" and groups did this already.
2. **A test of "always allow" changed its expectation:** with no request left, the focus goes to "No approvals waiting", no longer to the page's title.
3. **The reason is read by one region for the page** (`approvals-announcement`), not by each card. The cards still show it; they lost `role="alert"`. Refusals that a toast has read already are not put into the region.
4. **"Load more" keeps the focus too**, and then hands it to the first new request. It came with `useListFocus`.
5. **Cancel in a deny form** gives the focus back to the Deny button. Otherwise it would have dropped it.
6. **The code field of a card is read-only, not `disabled`,** when the request expires while somebody types in it.
7. If more requests are waiting than are loaded, one that vanishes under the focus is looked up once (`/approvals/pending?approvalId=`, an address the page used already) before the page says it is settled. It may only have moved to a later page.
8. The names carry device and organization as well as the action: two requests in one group have the same action.

Known and left: for a batch approval, and for "register a device" on a single one, the answer of `lib/intentApprovals.ts` does not tell whether a toast was shown. The reason is then read by the region in any case, so sometimes twice. Lines for that file are below.

## Checks

All on the finished code.

| Check | Result |
|---|---|
| Tests of `components/approvals` | 24 of 24 files, 395 tests passed |
| Web tests that read the source from disk, with the locale and i18n tests, this folder and every test that names `approvals` | 263 of 263 files, 6164 passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings in 6989 files |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: nothing under `apps/api` changed |
| The rest of the web tests | not run |
| End-to-end tests | not run |

One reviewer read the difference, one round: 8 findings. Fixed: new requests in a partly decided group, a false "no longer waiting", the same words twice in a row, a silent refusal across organizations, the panel's focus after a full success, names of Confirm denial, the code field. In part: reasons read twice (the rest needs `lib/intentApprovals.ts`). Left: "Cancel", "Review" and "Review again" keep their plain names, because only one such form or panel is open at a time; the password field belongs to other pages too (lines below).

## Seen red

- `ApprovalsInbox.focus.test.tsx` was written first. Against the old code 29 of its first 30 tests failed: focus on Body after each decision, `disabled` while it decides, no names, no region.
- Some of those had wrong test data or an unstable stand-in for the live events. With that corrected, nine tests ran against the old page again: eight failed for the right reason. "Goes back to its button when the question is closed" passes there too: it worked before and is there to keep it so. So is "keeps the focus on Confirm denial", the one of the 30 that was never red: the test page does not drop the focus of a disabled button as a browser does.
- The review led to six more tests. With five parts of the change taken out again, exactly five failed: the same words a second time, a request that moved to a later page, new requests in a partly decided group, a refused denial read twice, and the panel that goes with its refusal. The sixth ("says so with more pages waiting too") failed against the old page.
- 18 older tests went red on the change. 16 looked for `disabled` and now look for `aria-disabled`; the ones about an unreadable plan, an expired request, a missing password and a running decision now also press the button and see that nothing is sent. One expected the page's title (deviation 2), one expected no `role="alert"` at all.

## To look at in a browser

Nothing here was looked at in a browser.

1. Data: three single requests. Tab to Approve of the first, Enter. The focus ring is on the heading of the second and is not cut off; Enter again does nothing.
2. Data: one request. Approve it: the ring is on "No approvals waiting".
3. Data: a group of three and one single request. Approve the first of the group, then "Approve all": focus on the next heading each time.
4. Data: a request that needs an approver device, in an account without one. Approve: the focus stays on the button, and a screen reader (NVDA, VoiceOver) reads the reason once.
5. Data: two requests, two sessions. Put the focus on Approve of the first, decide it in the other session. The focus goes on, and the sentence is heard as well as the new heading. Which comes first differs between screen readers.
6. Data: an eligible "always allow" request and one more. Confirm the question: focus on the next heading. Escape: focus back on the button.
7. Safari, with the mouse: approve the first of several. The page does not jump.
8. 375 px wide, a tall card: after Approve the next heading is in view for the keyboard.
9. An inactive button looks as it did (half opacity). Under the pointer it still gives way a little when pressed, since the global style knows only `:disabled`.
10. Data: a request about to expire that asks for a code. Type until it expires: the field takes no more, and the focus is still in it.

## Decisions for the owner

1. **Should pressing Deny move the focus into the field for the reason?** Today it stays on Deny, and the field comes *before* the button in the page, so one goes back with Shift+Tab. Recommendation: yes, as a change of its own; it alters how denying works, so it was not made here.

## Lines for files of others

**`apps/web/src/lib/intentApprovals.ts`**: tell the page when a toast has shown the reason. In `IntentBatchOutcome`, each refusal gets `toasted?: true`, for example:

```ts
  | { outcome: 'batch_step_up'; toasted?: true }
```

and in the `catch` after `runAction` in `decideIntentApprovalBatch` each return gets it:

```ts
    if (isStepUpRequired(err) || isBatchReauthRequired(err)) {
      return { outcome: 'batch_step_up', toasted: true };
    }
```

Then in `ApprovalsInbox.tsx`, `decideGroup`: `const toasted = outcome.outcome !== 'decided' && outcome.toasted === true;`. A single decision returns plain words, so its `needs_device` would need a second word or an object.

**`apps/web/src/components/approvals/ApprovalReauthField.tsx`** (also used by the chat and the run card, so not changed): on both inputs, in place of `disabled={disabled}`:

```tsx
            readOnly={disabled}
            aria-disabled={disabled}
```

with `aria-disabled:cursor-not-allowed aria-disabled:opacity-50` in place of the two `disabled:` classes, and on the mode switch:

```tsx
            onClick={() => { if (!disabled) onModeChange(otherMode); }}
            aria-disabled={disabled}
```

**`apps/web/src/components/ai/ScriptProposalApprovalCard.tsx`**: its "Approve" and "Reject" have no object in their names. It knows no title of the request; a prop would be needed: `requestTitle?: string`, and on the two buttons

```tsx
            aria-label={requestTitle ? t('approvals:approveNamed', { title: requestTitle }) : undefined}
            aria-label={requestTitle ? t('approvals:denyNamed', { title: requestTitle }) : undefined}
```

The second changes the word from "Reject" to "Deny"; whoever owns the card decides whether the visible word follows. `ApprovalsInbox.tsx` would pass `requestTitle={title}`.

**Documentation:** no lines. The pages that name Action approvals do not describe the keyboard.

## Release note

In Action approvals, keyboard focus now moves to the next request after you approve or deny one, so you can work through the list without starting again at the top. Screen readers hear what each button is for, why a decision was refused, and when someone else has already decided the request you were on.

## Pull request text

**fix(web): after a decision in Approvals the next request has the focus**

```md
## Summary

- After a decision in Action approvals the keyboard focus goes to the heading of the next request, or to the sentence that says none is left. It never lands on an Approve button, so one more Enter decides nothing.
- The buttons stay focusable while they decide (`aria-disabled` with a guard). A refused decision leaves the focus on the button, and the reason is read out.
- Every decision button says what it does and to what: "Approve: Install updates, HOST-1, Example Org".
- When somebody else settles the request that has the focus, the page says so and the focus goes on.

A decided request now leaves the list at once; the list is read again behind it. Order, filters, second factor and the question before "always allow" are unchanged.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Action approvals page

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests: `ApprovalsInbox.focus.test.tsx`, with real key presses
- [ ] Manual testing: not done in a browser

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: list page; uses `useListFocus`, `EmptyState`, `ConfirmDialog`, `PageHeader`; adds 0 hand-written tables, overlays, tab strips, search boxes and formatters

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDDy1nJ3grAFZnpvFE
```
