# Handoff: #14904, second round (configuration policy page)

PR 15043, branch `feature/14884-shared-ui-parts/wave-14904`. `origin/main` had not moved, so nothing was merged into the branch. Web only; no change in `components/shared/record/`.

## Verdict per point

1. **Refused re-read and unsaved work: fixed.** A 403 or 404 replaces the page only when the feature editor, the details form and the Applies-to draft are all clean when the answer arrives. Otherwise the page, the edit and its guard stay. A notice (`config-policy-reread-refused`) says what the server answered, that the changes are kept, and offers Retry. While the Applies-to drawer is open the notice is drawn inside it. The strip then shows where the policy applies as unknown, as after any other failed re-read. The old test starts clean now; 403 and 404 are each tested for the drawer and for Deactivate, and also for the details form (403) and a staged Applies-to draft.
2. **A later good answer brings the page back: fixed.** `refreshPolicy` sets the state to ready. Added to it: only the newest read decides, so a slow refusal cannot replace a page that a newer read already confirmed.
3. **State action wiring: two page tests added.** Deactivate through its question sends the PATCH; an Activate answered 403 shows `config-policy-state-error`. Each fails with its wire removed.
4. **Two small tests added.** The browser title drops the policy's name on a refused page; Copy is absent for a role that cannot write and for access limited to some sites, and present for a viewer who may copy. Each fails with its condition removed.
5. **Restore's hint: carried by the result.** The shared menu has a line only for an action that is blocked. The message after Restore says "Policy restored as Inactive"; a test now holds it. No question was added, because Restore asks none today. The unused string `restoreHint` is removed in the 8 locales.

## Checks

| Check | Result |
|---|---|
| New tests before the change | 10 failed as intended; an 11th failed on a wrong fixture, corrected |
| `src/components/configurationPolicies` | 102 files, 1544 passed |
| `src/lib/__tests__`, `src/locales`, `src/lib/i18n`, `shared/record`, `shared/states` | 114 files, 1968 passed, 1 todo |
| eslint on the changed files | clean |
| `pnpm pre-pr` (includes the web typecheck) | 57 passed, 0 failed, 0 skipped |
| Chromium, stubbed API: details form edited, Deactivate, re-read 403 (1280 px) and 404 (375 px) | edit kept, no overflow, no page error; a refused Retry keeps focus, a good one moves it to the title |

## Not verified

- The notice inside the Applies-to drawer was tested in Vitest only, not opened in a browser.
- The three `config-policy-*.spec.ts` Playwright specs, the whole web suite and the whole API unit suite were not run. CI was not awaited.
- The new string `policies:policyRecord.unsavedKept` needs a native reader in 7 languages.

## Decisions for the owner

- A page replaced by a 403 has no Retry: the shared state part offers none for a refusal. The page comes back when a later re-read succeeds or the browser reloads. A Retry there would be a change to the shared part.
- A refused re-read does not replace the page later, when the edit is discarded; the notice stays until Retry or the next re-read.
- Still open from the first round: the organization as badge and as "Managed by"; the user docs still place Copy and Deactivate in the header; French "stratégie" or "politique".

## Release note

The configuration policy page uses the shared record layout: Copy, Deactivate, Archive and Restore are under More actions, and a policy you cannot open or that no longer exists says so. If the server refuses to re-read the policy while you have unsaved changes, the page keeps them and offers Retry.
