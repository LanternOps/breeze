# Handoff: keys and screen reader in fleet design, combined reports, AI for Office and temporary passwords

Branch `fix/keys-reports-and-ai`, base `fix/shared-parts-joined-38`. No pull request was opened.

| Point | Result | What it is now |
|---|---|---|
| S2 | fixed now | The names say what and to what. Fleet design: "Accept displacement: *name*". Combine reports: the boxes of one CC address are a group with the address as its name. Organization policy of AI for Office: each custom rule is a group, with "Action: *rule*" and "Remove rule: *rule*"; its name and pattern fields have names. |
| S4 | fixed now, temporary password only (as decided in the brief) | The password opens in a window that takes the focus. Only **Done** closes it, not Escape and not a click beside it. It says that the password is shown once and has a copy button. The password is in the state of the component only: not in the address, not in storage, not in a log, and it is gone after Done. A failed request says so; the button stays only where the server still gives the password. One way out remains, see "Decisions" 1. |
| S13 | fixed now | The tabs of AI for Office are the shared tab strip: arrow keys, Home and End, `aria-selected`, and a panel named by its tab. |
| S15 | fixed now | The CC field of a report series has a label, and the hint and the error belong to it. The error is read out. |
| S18 | fixed now | What an Apply did and did not do is read out once. A failed part is an alert. Confirm keeps its place while it runs; then the focus goes to Close. |
| S20 | fixed now | Turning a page of Storage runway keeps the list and the focus. The new range is read out. A page that fails leaves the old rows and says so, with a retry. |

## Deviations

1. The temporary password got a file of its own, `ai-risk/TempPasswordWindow.tsx`, with its test. `ApprovalHistoryFeed.tsx` uses it.
2. Two lines were taken out of `src/lib/__tests__/baselines/controls-have-names.txt` (policy editor, series recipients): those controls have names now.
3. A change of the window or a filter in Storage runway still replaces the list by "Loading…". The old rows would pass for the answer to the new choice. Only turning a page keeps them.
4. Leaving the page while the password request still runs is not asked about, because there is no password to lose on the screen yet and the redirect to sign-in would be questioned too. If the server answered in just that moment, the password is used up and the reset has to be done again.
5. `combine-confirm` and `combine-cancel` in `CombineDialog.tsx` still use `disabled` while it saves. The finding was about the names in that window.
6. One old test of the password in the row was replaced by the tests of the window.

## Checks

All on the last commit of the branch (`bfeefbdea0`).

| Check | Result |
|---|---|
| Web tests: all files of the five changed folders (173) and all files that read the source from disk (229), together 398 of the 3653 test files of `apps/web` | 397 files passed, 1 failed; 7035 tests passed, 1 failed, 1 todo |
| `npx astro check` in `apps/web` | 7173 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 passed, 1 failed: `golangci-lint` could not compile, because a system header (`pcap.h`) was missing in the session |
| `golangci-lint` alone, after the header was installed | 0 issues. `pnpm pre-pr` was not run to its end a second time |
| API tests | not run, nothing under `apps/api` changed |

The one failed test is `src/lib/i18n/keyUsage.test.ts`. It names one place only, `organizations/Pax8OrderBuilder.tsx:314`. This branch does not touch that file; the line for it is below. It will keep the web job red until the base has it.

The other web test files did not run here.

### Seen red first

| Points | Before the change | After |
|---|---|---|
| S2 | 3 failed, 51 passed | green |
| S4 | 12 failed, 1 passed | green |
| S13, S15, S18, S20 | 15 failed, 79 passed | green |
| Points of the review | 4 failed, 59 passed | 63 passed |

One reviewer, one round. Its points were fixed, except the way out in "Decisions" 1 and the `Dialog` line below, which need files of others.

## To look at in a browser

Nothing was looked at in a browser. jsdom has no layout and no screen reader.

1. **Temporary password.** Data: an approved and executed Microsoft 365 password reset whose password was not revealed yet, signed in as the person who asked for it. AI governance, Approvals, open the row, press Reveal with Enter. The field has the focus and is selected; Tab stays in the window; Escape and a click beside it do nothing; Copy says "Copied"; Done puts the focus on the row.
2. **The same, with a screen reader.** The name of the field, the password and the warning are read once.
3. **Copy without permission.** Same data; block the clipboard for the page. The window says that it was not copied, and the field can be copied by hand.
4. **Reload with the password open.** Same data. The browser asks before it leaves.
5. **Tabs of AI for Office.** Data: a partner with AI for Office, a person who may read templates. Arrow keys, Home and End move through the tabs. At 375 px the strip scrolls sideways and the tabs are not cut off.
6. **Unsaved policy.** Data: one customer organization. Change its policy, then choose another tab by key. The question appears; after Cancel the policy is still there and Organizations is still the selected tab.
7. **Apply in fleet design.** Data: a saved fleet design with at least two parts, of which one fails (for example a part that was deleted in the meantime). The alert and the applied parts are each read once; the focus is on Close.
8. **Storage runway.** Data: more than 25 drives with a forecast. Next by key several times up to the last page: the focus stays on the button, the range is read, the list does not jump. Then once with the network off: the old rows stay, with a notice and a retry.
9. **Combine reports.** Data: two report series with different CC addresses. With a screen reader, each box is read with its address.
10. **Long names.** Data: a custom rule with a name of about 60 characters, in German. The rows of the policy editor look as before.

## Decisions for the owner

1. **Browser Back within AI governance still loses an open password.** The tabs there are steps in the same page (`#approvals`), so no question is asked, and the list goes away together with the window. Recommendation: draw the window in `AiRiskDashboard.tsx`; the lines are below.
2. **"The user must change it at next sign-in"** is shown always. The server sends `forceChangeNextSignIn` along and the page does not look at it. The documentation says that the reset always sets it. Recommendation: leave the text while that is so.

## Lines for files of others

**`apps/web/src/components/ai-risk/AiRiskDashboard.tsx`** (decision 1):

```tsx
import { useTempPasswordReveal } from "./TempPasswordWindow";
// beside useConversations(...):
const tempPassword = useTempPasswordReveal();
// on <ApprovalHistoryFeed … >:
tempPassword={tempPassword}
// beside {drawer}, outside the conditions of the tabs:
{tempPassword.window}
```

With it, in `ApprovalHistoryFeed.tsx`: take `tempPassword: TempPasswordReveal` as a prop, export `ApprovalList` as `ApprovalHistoryFeed`, and remove the wrapper that calls the hook and draws the window. Add a test that opens the password, changes the hash to another tab and finds the window still there.

**`apps/web/src/components/shared/Dialog.tsx`**, `handleKeyDown`: in a window without any control, Tab leaves the window. In place of `if (nodes.length === 0) return;`

```tsx
if (nodes.length === 0) {
  e.preventDefault();
  panelRef.current.focus();
  return;
}
```

**`apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`** makes `src/lib/i18n/keyUsage.test.ts` fail. It is the same on the base:

```tsx
showToast({ type: 'warning', message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown') });
```

**`apps/web/src/components/fleetDesign/ApplyDrawer.tsx`**, for whoever works on it next: a preview answer that arrives after the drawer was closed and opened for another design is not dropped. It was so before.

**Documentation**, `apps/docs/src/content/docs/features/identity-console.mdx`, "Retrieving a Microsoft 365 reset password", after "because it will not be shown again.":

> It opens in a window that only **Done** closes. If the request fails, the page says so, and the button stays as long as the password can still be revealed.

**Documentation**, `apps/docs/src/content/docs/features/disk-space-over-time.mdx`, after "The list shows 25 rows per page.":

> If a page cannot be loaded, the rows of the page before stay, with a notice and a retry.

`docs/agents/ui-coherence.md`, section 7: one hand-written tab strip fewer (AI for Office).

## Release note

- A temporary password now opens in a window of its own that only **Done** closes, so that a stray key or click does not lose it. It has a copy button.
- **AI for Office**: the tabs work with the arrow keys.
- **Storage runway**: turning a page keeps the list and your place in it. If a page cannot be loaded, the rows stay and you can try again.
- **Fleet design**: a screen reader reads what an Apply did and what it did not do.
- Controls in the policy of AI for Office, in Combine reports and in the recipients of a report series have names that say what they belong to.

## Pull request text

**Title:** fix(web): keys and screen reader in fleet design, combined reports, AI for Office and temporary passwords

**Body:**

## Summary

- The temporary password of a reset opens in a window that takes the focus, that only Done closes and that has a copy button. A failed request can be tried again only where the server still gives the password.
- The tabs of AI for Office are the shared tab strip.
- The result of a fleet design Apply is read out, a failed part as an alert. Turning a page of Storage runway keeps the rows and the focus.
- Controls that stood several times under the same name now say what they belong to, in all eight languages.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** one list in AI governance, AI for Office, the Apply drawer, report series, the Storage runway list

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests. They press real keys and check where the focus is; each was seen red before the change.

- [x] `apps/web`: 398 of 3653 test files (the changed folders and every test that reads the source from disk), 397 passed. `keyUsage.test.ts` fails on `Pax8OrderBuilder.tsx:314`, which is the same on the base.
- [x] `npx astro check`: 0 errors. `pnpm pre-pr`: 80 of 81 passed; the Go lint needed a system header and passed after that was installed.
- [ ] Manual testing: not looked at in a browser.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Page type and shared parts (`docs/agents/ui-coherence.md`, section 6): no new page. Uses `Dialog`, `OverflowTabs`, `ReadFailed` and `StateRegion`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0; one tab strip removed.

## State
Done. Nothing is running.
