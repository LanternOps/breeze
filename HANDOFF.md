# Handoff: the browser tests follow the pages (tickets, money, organizations, dashboard)

Branch: `fix/e2e-specs-work-and-money`, from `origin/fix/shared-parts-joined-35`. Only `e2e-tests/` is changed, no page.

| Point | Result |
|---|---|
| 24 specs followed into the code of the base and run on a seeded stack | fixed now: 11 were red, all 24 are green (58 of 58 tests, two full runs in a row on the final state) |
| Product tour opens over the page | fixed now: `helpers/productTour.ts`, in 23 specs (`portal-visibility` opens only the portal, which has no tour) |
| Page wrong, spec right | **one found, see the next section.** Nothing changed there |
| Dead selectors in helpers that other specs use | left: lines below |

## The page is wrong: every page load moves the focus to the "Breeze AI" button

- **Where:** `apps/web/src/components/layout/DockShell.tsx`, the `useLayoutEffect` on `[shown?.id]`, line `if (inDock || nowhere) {`.
- **What a person sees:** a moment after each page load (0.7 to 2.1 s on this stack) a focus ring appears on the Breeze AI button in the header. Somebody who works with the keyboard presses Tab and lands on "Help and docs", not at the start of the page, so what stands before it is skipped. A screen reader reads out the AI button on every page.
- **Measured:** 8 of 8 page loads (`/`, `/contracts`, `/tickets`, `/devices`, `/organizations`, `/settings/profile`): `document.activeElement` is `body`, then `ai-assistant-toggle`; the next Tab gives "Help and docs".
- **Why it was not on purpose:** the comment above the line says "However it was *closed*, the focus does not stay in what is now inert". `git log -S'if (inDock || nowhere)'` gives `ad17c488da` (2027-01-01), which widened `if (inDock)` for Safari, where a pressed button has no focus. The effect also runs at the first mount, when nothing was ever open and the focus is always "nowhere". No test loads the dock with nothing open.
- **Repair, tried in a unit test and taken back** (red without it: the AI button has the focus; green with it; 39 of 39 tests of the three `DockShell` files):

```diff
-      if (inDock || nowhere) {
+      // At the first load nothing was open: the focus stays where the browser starts.
+      if (lastShownId.current && (inDock || nowhere)) {
```

```tsx
// DockShell.keyboard.test.tsx
it('a page that loads with nothing open leaves the focus where the browser starts', () => {
  open();
  expect(document.body).toHaveFocus();
});
```

### Smaller things seen, not clearly faults

1. `Toast.tsx`: on a server that cannot send mail, the message with the invite link stays until it is closed. On the Users tab of an organization, at 1280 x 720, it lies over the open menu of the row that was just added. "Send the invite again" cannot be pressed until the message is closed. That it stays is on purpose; that it covers the menu is probably not.
2. `TrustStatusCard.tsx` line 186: the public address of a trust page and its Copy button are shown before the page is published. Whoever opens it gets a 404. The badge beside it says that it is not published. It has been so since the page was made (`5fbf5f9220`, 2026-10-16).

## The specs

"Before" is the unchanged spec on the base. All were run, none only read.

| Spec | Before | What changed | Now |
|---|---|---|---|
| dashboard | green | tour | green |
| dashboard-clickthrough | green | tour | green |
| organization-record | red | "Work in this organization" stays on the record (`b7a3c2c160`), it does not go to `/`; waits for the switcher before the click; leaves no organization in view for the next spec | green |
| organization-record-users | red | send again and remove are in the row's menu (`7ea1ecf301`); looks in the table row, since the list draws each person twice; closes the invite message | green |
| organizations-board | red | the badge says "Last sync failed", because creating the integration starts a sync; the Unlinked figure is pressed only while no search narrows the list (`d8597c96ee`) | green |
| sites-reachability | red | bulk move in the new devices list, the old one is gone (`9873d7a496`) | green |
| tickets | red | the status options are the partner's own statuses, so they are chosen by name; the subject is edited behind the pencil (`4de46bb8f3`) | green |
| ticket-merge | green | tour | green |
| ticket-import | green | tour | green |
| multi-currency | green | tour | green |
| quote-contract-proposal | red | publishing a template asks first (`35b40a97db`); the menu section is found by its test id, it is called "Service & Billing" now (`479ab26803`); looks for the contract in all organizations | green |
| agreement-standalone-signing | green | tour | green |
| autopay-enrollment | red | the list follows the organization in view; sending asks first; the stop page needs an enrollment to offer a stop, and ends with "Automatic payments are off" (`609861aa8c`) | green |
| autopay-processing-fees | green | tour | green |
| autopay-reminders | red | saving needs a second factor (`4866b4982a`): the spec has a partner and an admin of its own, with a passkey, and checks that nothing is stored before the factor is given | green |
| business-reports | green | tour | green |
| report-series | green | tour; leaves no organization choice behind | green |
| document-renderer | green | tour | green |
| trust-center | green | own organization | green |
| trust-center-embed | green | own organization through the shared helper | green |
| trust-center-frameworks | red | own organization; waits for "Unpublish", not for the address, which is there before | green |
| trust-center-gated | red | the same | green |
| trust-center-portal-edit | red | tour. It was red only because another trust spec took down the page of the same organization | green |
| portal-visibility | green | nothing | green |

No spec is left out for a service that is missing.

## Deviations

1. `autopay-reminders` leaves a partner and an admin (`e2e-reminders-…@example.com`) in the test database after each run. They have no organization, so other specs do not meet them.
2. Found without a test id, because there is none: the password field for a passkey (`#passkey-password`), the close button of a message (its name, "Dismiss"), a ticket's status option (its label). Lines below.
3. Playwright wants a newer Chromium than this machine has. The runs used the one that is installed.
4. Node 22.24.0 was used, `.nvmrc` says 22.23.4.
5. The API image was built without its optional malware-scan tool. No spec here uses it.

## Checks

- The 24 specs on a seeded stack: 24 of 24 files, 58 of 58 tests, two full runs in a row with 2 workers on the final state (one earlier full run was green too, one had 2 red tests, repaired since). The stack is torn down.
- `pnpm pre-pr`: 72 of 73 checks passed. The one that failed, the type check of `apps/api`, was ended by the machine for lack of memory. Run again alone it passed. Nothing in `apps/api` is changed.
- `astro check` for `apps/web`: passed, as a part of `pnpm pre-pr`.
- Web tests that read the source from disk: 217 of 217 files, 5019 tests passed, 1 marked "todo".
- Unit tests in `e2e-tests` (vitest): 8 of 8 files. Two of them need the browser and were run with the installed one.
- Type check of `e2e-tests`: 3 errors, all there before and in files of others (`helpers/topologyWorkerFixture.ts` 34, `tests/ai-agents.spec.ts` 72, the import in `topologyFixtures.ts` of `apps/web`).
- API tests, contract tests, integration tests: not run, no route or service is changed.
- One reviewer read the difference. Repaired after it: an assertion that a long list could have satisfied by itself, an organization choice left behind for the next spec, a race while clearing it, an extra organization in the test database, a wait for a message that could have closed by then, three wrong comments.

## What was seen red

- The unchanged specs on the base: 11 of 24, each for the reason in the table.
- `organization-record` and `quote-contract-proposal` once more, in the second full run: both read the page before it was ready. After the repair: one run of the two with four others, then two full runs, all green.
- The unit test for the focus, without the repair in `DockShell.tsx`.

## To look at in a browser

1. The focus after a page load. Data: any signed-in person, nothing open in the dock. Open `/contracts`, touch nothing, wait two seconds: no ring on the Breeze AI button. Press Tab: the first stop is at the start of the page. (Today both fail.)
2. After the repair: open Breeze AI from the header, close it with its Close button: the focus is back on the header button. The same in Safari.
3. The invite message over the row's menu. Data: an organization without members, a server without a mail service. Organization > Users > Invite user, then open the menu of the new row at 1280 x 720.

## Decisions for the owner

1. **Repair the focus before the release?** Recommendation: yes. It is one condition, and it touches every page for everybody who works with the keyboard.
2. **Show the address of a trust page before it is published?** Recommendation: keep it, people prepare links; add "opens once the page is published" beside it.
3. **Run more of these specs in pull requests?** Recommendation: add `quote-contract-proposal` and `organization-record` to the Portal Dev E2E job first. The reason why the first is left out there no longer holds (see the next section).

## Lines for files of others

- `apps/web/src/components/layout/DockShell.tsx` and `DockShell.keyboard.test.tsx`: the repair above.
- `apps/web/src/components/settings/ProfilePage.tsx`, `<input id="passkey-password"`: add `data-testid="passkey-password"`.
- `apps/web/src/components/shared/Toast.tsx`, the button with `aria-label={t('shared.toast.dismiss')}`: add `data-testid="toast-dismiss"`.
- `apps/web/src/components/tickets/TicketFocusHeader.tsx` line 247: `<option key={s.id} value={s.id} data-core-status={coreStatus}>`, so a test can find "resolved" without its name.
- `e2e-tests/fixtures.ts`: in `authedPage` and `cleanPage`, after `newContext(…)`: `await skipProductTour(ctx);` (from `./helpers/productTour`). Then no spec has to do it itself.
- `e2e-tests/pages/AuthPage.ts` line 21: `form[data-hydrated="true"]` is set nowhere in `apps/web/src`, so `goto()` always times out. Replace the line with `await waitForLoginFormReady(this.page);` (from `./hydration`). `auth.spec.ts` uses it three times.
- `e2e-tests/pages/DevicesPage.ts`: `gotoClassic`, `gotoClassicAgents`, `rowSelect`, `bulkActionsTrigger`, `bulkMoveSite`, `bulkMoveSiteDisabledReason` belong to the devices list that was removed in `9873d7a496`: delete them. `manual-assets.spec.ts` line 15 still calls `gotoClassic()` and has to move to `goto()`.
- `.github/workflows/ci.yml`, step "Run the portal hydration specs": the comment says that `quote-contract-proposal.spec.ts` is left out for a known failure on the contracts tab. It passes now: add `tests/quote-contract-proposal.spec.ts` to the command and delete that part of the comment.
- Documentation (`apps/docs`): nothing.

## Release note

None. Only tests are changed.

## Pull request text

test(e2e): the specs for tickets, money, organizations and dashboard follow the pages

Refs #14905

The pages changed in the last weeks: lists are drawn by shared parts, actions moved into row menus, some steps ask first, and payment settings need a second factor. These specs run in no pull request, so 11 of 24 had turned red without anybody seeing it.

- Each spec was run on a seeded stack before and after. Before: 13 of 24 green. After: 24 of 24, 58 tests, in two full runs in a row.
- `autopay-reminders` signs in as an admin of its own who has a passkey, and checks that nothing is stored before the second factor is given.
- The trust center specs each have their own organization. They ran side by side on one and took down each other's page.
- Two small helpers: `productTour.ts` marks the tour as seen, `orgScope.ts` starts in all organizations and leaves no choice behind for the next spec of the worker.

Only files under `e2e-tests/` are changed.
