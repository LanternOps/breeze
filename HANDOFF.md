# Integrations: keep what was typed

Branch `fix/integrations-keep-what-was-typed`, from `origin/fix/shared-parts-joined-50`. No pull request was opened.

| Point | Result |
|---|---|
| 1. `/integrations` asks before typed, unsaved values are lost | **Fixed now** |
| 2. The eye: the next typed secret is hidden again | **Fixed now** |
| 3. Accounting: a text that names a button "Refresh settings" | **Left: nothing to correct.** The page has that button (`AccountingConnectionPanel.tsx`, key `accountingConnection.refreshSettings`, in English "Refresh settings"). The text `multiCurrencyUnknown` uses the words of the button in all 8 languages. The message of the API and the documentation page name it correctly too. |

## Point 1, file by file

The page uses the shared part `settings/unsavedForms.tsx` as it is. Each card compares with what it was filled with or last saved as. It never compares with the read after a save, because that read can fail.

**Reports typed text now**

| File | What counts |
|---|---|
| `IntegrationsPage.tsx` | Holds the question: another entry, group or accounting provider, the list on a small screen, Back and Forward, a switch of the organization, leaving |
| `GoogleWorkspaceIntegration.tsx` | Domain, admin address, key |
| `M365Integration.tsx` | Tenant, app, secret |
| `SecurityIntegration.tsx` | Name, address, token |
| `HuntressIntegration.tsx` | Name, account, four secrets; a generated webhook secret counts until it is saved |
| `Pax8Integration.tsx` | Name, client ID, two secrets. The name that the card takes over from before a disconnect does not count |
| `LinkSubscriptionPicker.tsx` | A chosen contract with what follows it, and the sync switch |
| `EdrProvidersIntegration.tsx` | The form for a new connection |
| `EdrProviderConnectionCard.tsx` | Name, switch, two intervals, credentials, address |
| `BackupProvidersIntegration.tsx` | The form for a new connection |
| `BackupProviderConnectionCard.tsx` | Name, two switches, credentials that are entered again |
| `AccountingFeeSettings.tsx` | The autopay fee reference |
| `AccountingSettingsStep.tsx` | The four default accounts |
| `AccountingMappingWorkbench.tsx` | The income account, and a record that was chosen for a row and not confirmed |
| `StripePaymentsIntegration.tsx` | The key |
| `MappingOrgField.tsx` (`useMappingDrafts`) | Organizations chosen and not saved, in the lists of SentinelOne, Huntress and Pax8. It held the page already; now it also holds the entry |

**Nothing to type or to lose**

- No field of their own: `AccountingConnectButton`, `AccountingConnectionPanel` (its forms are the files above), `AccountingProviderCards`, `AccountingMappingList`, `IntegrationPanelHeader`, `M365ActionsStaleManifestTable`, `M365ConfirmTenantPanel`, `M365CustomerGraphReadCard`, `M365CustomerGraphActionsCard`, `M365TenantSection`, `Pax8CompanyList` (its choices are in `useMappingDrafts`), `Pax8Disconnect`, `Pax8SubscriptionList`, `matching/SuggestionChip`, `useMappingMove`. The `.ts` files of the folder draw nothing.
- `RemoteCandidatePicker`: a search field and a choice; the choice is held by `AccountingMappingWorkbench`.

**Left, a choice and not typed text** (decision 1 below): `AccountingTenantPicker` (the organization of the provider), `AccountingCustomerImport` (ticked customers), `matching/SuggestedMatchReviewModal` (ticks taken out), `EdrUnlinkedEndpoints` (the device picked in its window).

**Files of others, not changed**

- Need lines, see below: `UnifiIntegration.tsx` with `unifi/` (`ApiKeysCard`, `ConnectionChooser`, `ControllersCard`, `SiteMappingCard`, `TelemetryCollectorsCard`), the three TD SYNNEX panels, the PSA pages, the webhook pages.
- Need none: `ConnectionHealthPanel.tsx` has no field. `ConnectionHealthSettingsCard.tsx` sends each change at once. `EdrTenantMapping.tsx` and `BackupProviderCustomerMapping.tsx` send a choice at once, or after their own question. `unifi/TelemetryViewerCard` has only a choice of what to show. `unifi/ConnectedSummaryCard`, `RestrictedKeyNotice` and `SyncHistoryCard` have no field.

## Deviations

1. There are three commits and not two. The third holds what the review found. Folding it into the second would have needed a force push.
2. `LinkSubscriptionPicker` is also used in the contract editor. That page has the same shared context, so it now asks too when a contract was chosen there and not linked.
3. A record chosen for an accounting row counts also while the other tab (customers or items) is open, because the choice waits there. If somebody puts the choice back and then changes the tab, the page asks once too often: without the rows it cannot see that the choice equals the proposal.
4. `BackupProviderConnectionCard`: after a save, a field that nobody touched follows the stored value again. Before, it stayed at what was typed, even when the server had stored it without spaces.
5. The question has the existing words ("Discard unsaved changes?"). No language key was added.
6. Existing behaviour that was seen and left: text typed into the Google or Microsoft 365 card while its save runs is replaced by the read after the save. The button "Refresh settings" of accounting reads the panel again and does not ask.

## Checks

| Check | Result |
|---|---|
| `src/components/integrations`, the contract window for Pax8, the tests of `settings/unsaved*` | 70 of 70 files, 1601 tests passed, 4 skipped (cards without a secret, in the new test file) |
| Every web test that reads the source from disk, all of `src/lib/__tests__`, and the tests of pages that use the changed parts | 269 of 271 files passed, 6187 tests passed, 4 failed. Run on the final state |
| The 4 failures | `questionsCloseAfterTheChange.test.tsx` (1, Microsoft 365 mailboxes) and `siteLimitPages.test.tsx` (3, AI for Office). **The same 4 fail on the base without this change**, run alone. Cause not looked into |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 of 81 steps passed. The Go linter failed because the C header `pcap.h` was missing on the machine; with it installed, the same linter command reports 0 issues. The whole of `pre-pr` was not run again |
| API, contract and integration tests | Not run: no route or service was changed |
| One reviewer, one round | No serious finding. Fixed: the chosen accounting record; a backup address whose field is gone asked wrongly; the EDR card without the right to edit. Left: the choices in decision 1 |

### Seen red

- The eye: 9 of 13 tests failed on the old source, because the field stayed readable. 4 passed there.
- Page and cards: 48 of 79 tests failed on the old source (27 passed, 4 skipped), because nothing asked. The tests that say "asks nothing" pass on the old source too; they guard against a question too many.
- Review fixes: the accounting record and the backup address, 2 of 2 failed first. The EDR condition has no test of its own.

## To look at in a browser

Nothing was looked at in a browser. Steps 1 to 5 need a partner administrator.

1. SentinelOne, connected. Type into the token, choose Huntress. The question comes; Cancel keeps the text and the focus returns to the entry. Confirm opens Huntress.
2. The same with Back and Forward, after two entries were opened. After Cancel the address is the one of the open entry.
3. A window 375 px wide: the same with the list of entries. After Cancel it shows the open entry.
4. Google Workspace, two organizations. Type an address, change the organization in the header. One question, and only one.
5. SentinelOne: open the eye, type a token, save, type again. The new text is hidden.
6. Microsoft 365: a real consent, there and back. No question, and the result is shown.
7. Accounting, two providers configured: a real connection, there and back. No question. Then type a fee reference and choose the card of the other provider: the question comes.
8. Accounting, customers: choose another record in a row, go to another entry: the question comes. Confirm the match and try again: none.
9. With a screen reader: the question is read, Escape closes it, and the focus returns.

## Decisions for the owner

1. **Should choices ask as well?** (the four files under "Left, a choice".) Recommendation: no. They are made again in seconds, and no text is lost.
2. **Should "Refresh settings" of accounting ask when a form below it has text?** Recommendation: yes, as its own small change; better still, the panel keeps its forms while it reads.

## Lines for files of others

None of these was compiled or tested. The import is `import { useUnsavedForm } from "../settings/unsavedForms";`, with the path of the file. The page needs nothing more.

- `integrations/UnifiIntegration.tsx`, in `UnifiPanel` after `useUnifiIntegration()`: `useUnsavedForm(apiKey !== "" || accountLabel !== "" || controllerDraft.controllerUrl !== "" || controllerDraft.apiKey !== "");`
- `integrations/unifi/useUnifiIntegration.ts`: `selection` and `collectorDrafts` need what they were filled with kept beside them (set at both `setSelection(Object.fromEntries(saved…))` and at the first `setCollectorDrafts`), then `useUnsavedForm` with the difference.
- `integrations/unifi/ApiKeysCard.tsx`, after the states: `useUnsavedForm(newLabel !== "" || newKey !== "" || renaming !== null || replacing !== null);`. This also asks for a rename that was only opened; for an exact answer compare `renaming.value` with the stored label.
- `settings/TdSynnexSftpPanel.tsx`, after `fillForm`: `useUnsavedForm((Object.keys(config) as (keyof ConfigForm)[]).some((key) => config[key] !== filled[key]));`
- `settings/TdSynnexEcExpressPanel.tsx` and `settings/TdSynnexCatalogPanel.tsx`: first a `filled` state and a `fillForm` as in the SFTP panel, in place of each `setConfig(configFromStatus(…))`, then the same line.
- `psa/PsaConnectionForm.tsx`, after `useForm`: `useUnsavedForm(Object.keys(dirtyFields).length > 0);`
- `webhooks/WebhookForm.tsx`: add `isDirty` to `formState: { errors, isSubmitting }`, then `useUnsavedForm(isDirty);`
- `psa/PsaConnectionsPage.tsx` and `webhooks/WebhooksPage.tsx`: for Escape and the backdrop of their windows, `useDiscardGuard` with `holdsPage: false`. The form has to report its state to the page for that.
- `psa/PsaAlertTicketingCard.tsx`: keep what `hydrate` filled in, and `useUnsavedForm` with the difference.
- Documentation: no sentence became wrong, so no line is needed.

## Release note

Integrations asks before it discards what you typed. If a card holds text that is not saved, Breeze asks when you open another integration, go back, switch the organization or leave the page. UniFi, TD SYNNEX, PSA and webhooks do not ask yet. After a save, the next key or password that you type is hidden again.

## Pull request text

**fix(web): Integrations asks before typed values are lost**

Refs #14905

On Integrations, a click on another entry discarded what was typed in a card, without a word. The page now asks first: for another entry, group or accounting provider, for Back and Forward, for a switch of the organization and for leaving.

- The page uses the shared `useUnsavedForms`. Each card reports whether it differs from what it was filled with or last saved as, so a form that was only opened, put back or saved asks nothing, and one whose save failed still does.
- The links that come back from Microsoft 365 and from an accounting provider ask nothing. Lists and tabs inside an entry do not either.
- Secrets are only compared. None goes into the address, a storage or a message.
- The eye of a secret field closes wherever the page empties the field, so the next secret is hidden while it is typed.
- What is sent to the server, and when, is unchanged.

Setting: none added or moved.

Tests: `IntegrationsPage.unsaved.test.tsx` (the page with its real cards), `typedCards.test.tsx` (each card), `secretEye.test.tsx`.
