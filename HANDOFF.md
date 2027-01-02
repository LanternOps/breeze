## State
Done. The branch is complete and pushed.

# Handoff: privileged access, second step

Branch `fix/access-requests-second-step`, from `origin/fix/shared-parts-joined-42` at `b4474bc2c2`, head `0b3d218876`. No pull request is open. No migration, no change under `apps/api` but the built index of the documentation.

## Points

| Point | State | Where / in one line |
|---|---|---|
| 1. A tab takes an unsaved default verdict away | fixed now | `PamPage.tsx`, `PamRulesTab.tsx`: the patch as given. `unsavedConfirm` is gone from the 8 language files. New `PamPage.unsaved.test.tsx`: tab strip, Back, Forward, switch of the organization, reload |
| 2. A lost answer of Save | fixed now | `PamRulesTab.tsx`: after no answer or a 5xx the setting is read again and the draft stays |
| 3. Grey switches without a reason | fixed now | One line above the list names `pam.manage_policy`; each locked switch has the same words as its title. The switches stay locked (rule 9) |
| 4. Names | fixed now | Approve and Deny name the request, "Remove signer" the signer or its row, each signer field is "Signer 1", "Signer 2" and so on |
| 5. Focus after Respond and Revoke | fixed now | `PamRequestsTab.tsx`, `PamOverviewTab.tsx`: `useListFocus` |
| 6. A second press | fixed now, one part left | Sends nothing and keeps the focus. `aria-disabled` on "Re-approve" is done; on the switch it needs `shared/Switch.tsx`, lines below |
| 7. Retry of the default verdict | fixed now | The card is a `StateRegion` |
| 8. A Retry that fails again is announced | fixed now, six places need a line of their own | `ReadFailed.tsx`. The six places do not tell the part when the read is over, lines below |
| 9. Documentation | fixed now | `pam.mdx`, and the index built again |

## Deviations

1. **Point 2, when the second read fails too:** nobody knows the saved value then. The card says that it could not be read and offers Retry, Discard waits, and Save sends whatever is chosen, also the former value. Without this Discard would show the old verdict after all.
2. **Point 2, a limit:** the setting is read once, right after the lost answer. A server that saves only after that read is not seen until the page is read again.
3. **Point 2, the message** of the failed save stays "Failed to update default verdict" also when the second read shows that it was saved. The card then shows the saved value, with nothing left to save.
4. **Point 3:** `ReadOnlyNote` has fixed words that do not name a permission, and its file is not mine. The line looks the same and is a paragraph in `PamRulesTab.tsx`. It covers the default verdict too, which is locked for the same reason.
5. **Point 5:** the next Respond gets the focus, so that waiting requests can be answered one after the other. After Revoke it is the link of the next row, not its Revoke button. A request that is still listed after the answer keeps the focus in its row.
6. **Point 6:** the guard holds until the list shows the change, not only until the answer. Between the two the switch still shows the old state, and a press would send the same request again.
7. **Point 8:** nothing is announced for a refresh that nobody asked for (the page reads again every 10 to 30 seconds), nor twice where a page brings other words or a key of its own.
8. **One line in a file outside my list:** `apps/web/src/lib/__tests__/baselines/controls-have-names.txt` loses `components/pam/PamSignerGroupsTab.tsx PamSignerGroupModal field 1`. The guard fails without this, because the field has a name now.
9. Three small commits follow the nine: they correct my own work after the wide test run and the review (the markup of `ReadFailed`, the line about the unread verdict, the list of the guard).

## Checks

Node 22.24.0 (pinned: 22.23.4).

| Check | Files run | Result |
|---|---|---|
| Web tests: all of `pam`, `shared`, `locales` and `lib/i18n`, every test that reads the source from disk, and the tests that look at a notice of `ReadFailed` or an alert in the folders that use it | 988 of 3662 | 24896 passed, 1 todo, 0 failed |
| `npx astro check` in `apps/web` | 7165 files | 0 errors, 0 warnings, 530 hints |
| API tests that read the documentation or its index | 4 of 4 | 64 passed, **1 failed, also on the base** |
| `pnpm pre-pr` (compares with `main`, so with everything in the base) | 78 checks passed | **1 failed: `golangci-lint`** |
| Integration tests | none | no route and no service changed |

- The failed API test is `mcpGuidancePromptTools.test.ts`, "publishes every domain and the full per-feature settings reference". It fails in the same way with the documentation and the index of the base. Not changed here.
- `golangci-lint` stops at `pcap.h: No such file or directory`: the header is missing where this ran. This branch changes no Go file.
- The other 2674 web test files were not run.
- One reviewer read the difference, one round. Fixed: the line about the unread verdict. Written down: the limit in deviation 2 and the places below.

## Seen red

Each test failed first, on the code before its point, for the reason in the right column.

| Point | Red because |
|---|---|
| 1 | no question appeared at the tab strip, Back and Forward. Switch of the organization and reload were green before: they describe what has to stay |
| 2 | the setting was read once, not twice; no line about the failed second read |
| 3 | the sentence was not on the page |
| 4 | no button "Approve: …", no field "Signer 1" |
| 5 | the focus was on the body of the page, in all four cases |
| 6 | two requests were sent. The two cases about a failure were green before |
| 7 | the focus was on the body after Retry |
| 8 | nothing was put into the alert after the second failure |
| Review | the line about the unread verdict went away with the permission |
| 9 | no test: a sentence of the documentation |

## To look at in a browser

Nothing was opened in a browser. Test data under `example.com` is enough.

1. Rules, one organization, a person with `pam:manage_policy`: choose "Auto-deny", open another tab, press Back, press Forward. Each asks once; Cancel keeps the choice and the address, "Discard" goes there.
2. The same with the switcher of the organizations and with a reload: the browser's own question.
3. The same choice, the API stopped, then Save: the line with Retry, Discard grey. Start the API, Retry: the line goes, the saved value is known.
4. Rules, a person without `pam:manage_policy`, at least one rule: the line above the list, the title of the switch, no flash of the line while the page loads for a person who has the permission. Also at 360 px.
5. Requests, two waiting requests, keyboard only: Respond, Deny, send. The focus goes to Respond of the next one, after the last one to "No elevation requests".
6. Overview, two active elevations, keyboard only: Revoke both.
7. Rules, one rule, slow network: press the switch twice quickly. One request, and the focus stays on the switch.
8. A screen reader (NVDA or VoiceOver), Requests with rows, then the API stopped: after Retry in the yellow notice its words are read again. They are not read again at the refreshes that follow. This is the one thing that no test here can prove.
9. A screen reader in the window of a signer group with two signers: the names of the fields and of "Remove signer".

## Decisions for the owner

1. **The words of a lost save** (deviation 3). Recommendation: leave them. The card shows the truth, and the same words stand for every failed save.
2. **The six places of point 8.** Recommendation: take the lines below into the next package of each area. Nothing is worse there than before.

## Lines for files of others

**`apps/web/src/components/shared/Switch.tsx`** (point 6, a switch that says that it waits):

```tsx
  /** A change is on its way: takes no press and keeps the focus. */
  busy?: boolean;
  …
      onClick={() => { if (!busy) onToggle(); }}
      aria-disabled={busy || undefined}
  …
        (disabled || busy) && 'cursor-not-allowed opacity-50',
```

and then in `PamRulesTab.tsx`, at the switch: ``busy={waiting.has(`toggle:${rule.id}`)}``

**A Retry that fails again stays silent in these six places** (point 8): the notice stays, `onRetry` returns no promise and `retrying` is missing.

| File | Line to change |
|---|---|
| `software/DeploymentList.tsx`, about 411 | add `retrying={list.loading}` |
| `patches/PatchList.tsx`, about 745 | add `retrying={catalog.busy}` |
| `pam/DeleteSignerGroupDialog.tsx`, about 99 | add `retrying={read.loading}` |
| `billing/InvoiceActions.tsx`, about 707 | `onRetryDeviceAppendix={loadPartnerDeviceAppendix}` |
| `billing/quotes/QuoteEditor.tsx`, about 2977 | `onRetryCatalog={loadCatalog}` |
| `fleet/FindingDrawer.tsx`, about 110 and 312 | `const [runsReading, setRunsReading] = useState(false);`, `setRunsReading(true);` before `getFinding(findingId)`, `setRunsReading(false);` in both handlers after the check of `cancelled`, and `retrying={runsReading}` at the notice |

These lines come from reading the code. They were not tried.

**Documentation:** nothing for others.

## Release note

Privileged access: an unsaved default verdict is no longer lost without a question when another tab is opened, and after a lost connection the page reads what was really saved. People who may not change rules now see which permission is missing. After a request is answered the keyboard focus goes to the next one, and buttons and fields say what they are for. When "Retry" fails again, screen readers announce it.

## Pull request text

**fix(web): privileged access asks before an unsaved choice is lost, and says what each control is for**

## Summary

An unsaved default verdict disappeared when another tab of the page was opened, and after a lost answer Discard could show a verdict that was no longer the saved one. Both could make a person believe that the wrong verdict was active.

- The tab strip, Back and Forward ask before they drop the choice, as a switch of the organization and a reload did already.
- After no answer or a 5xx the saved verdict is read again and the choice stays. When that fails too, the card says so and Discard waits.
- Locked switches say that `pam.manage_policy` is missing.
- Approve, Deny, "Remove signer" and the signer fields have names of their own.
- After Respond and Revoke the focus goes to the next row or the heading. Retry of the default verdict keeps it.
- A second press of a rule's switch or of "Re-approve" sends nothing while the first one waits.
- `ReadFailed` announces a Retry that fails again. What is seen does not change, and a refresh in the background says nothing.

What a rule or a verdict does, who may set it and what is sent are unchanged.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Privileged access page, and the notice of a failed read on other pages

## Type of Change

- [x] Bug fix

## Testing

988 web test files and `astro check` pass. New tests cover each point and failed before the change. Not opened in a browser.

## Checklist

- No setting is added. The default verdict keeps its one home, the Rules tab.
- Page type: list with tabs, as before. Shared parts: `useUnsavedForms`, `StateRegion`, `useListFocus`, `useMayChange`, `ReadFailed`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
