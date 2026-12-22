# `/integrations`: Integrations

- Component: `components/integrations/IntegrationsPage.tsx`. Type: Overview.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real connection to any provider, the hidden tab TD SYNNEX Digital Bridge, the settings for connection-health messages, the callback after a Microsoft consent, narrow screens. The tabs PSA and Webhooks are marked in [`integrations-psa.md`](integrations-psa.md) and [`integrations-webhooks.md`](integrations-webhooks.md).
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a (only one list on these tabs has a filter; the rest have none) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Overview, `#overview` | Open and recent problems of all connections: F9, F24. |
| Google Workspace, `#google` | One organization: F4, F5, F6, F14. |
| Microsoft 365, `#m365` | One organization, plus a table of old consents for the partner: F1, F11, F12. |
| UniFi, `#unifi` | Partner-wide; cloud and own controller: F3, F14, F21. |
| SentinelOne, `#sentinelone`; Huntress, `#huntress` | Partner-wide form and mapping: F18, F23. |
| EDR providers, `#edr` | Several connections; has the read-only state the others lack: F16. |
| Backup, `#backup` | Several connections: F10, F13, F19, F20. |
| Pax8, `#pax8` | Partner-wide: F7, F8, F15, F22. |
| TD SYNNEX, `#tdsynnex-ec` and `#tdsynnex-sftp` | Two forms, each with a price search: F2, F17. |
| QuickBooks, `#quickbooks`; Xero, `#xero` | Connection, mapping and import of customers: F14, F25. |
| Payments, `#stripe` | Connection only; has loading, error and Retry: F14. |
| PSA, `#psa`; Webhooks, `#webhooks` | Marked in their own files. |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 2, hand-written overlays (rule 14). The result of a test, for EDR and for backup. `components/integrations/EdrProvidersIntegration.tsx:328-332`; `components/integrations/BackupProvidersIntegration.tsx:233-240`.
- 3, the browser's own question box (rule 14). Six places: EDR (two), backup and Microsoft 365 (three). `components/integrations/EdrProviderConnectionCard.tsx:340`; `components/integrations/EdrTenantMapping.tsx:99`; `components/integrations/BackupProviderConnectionCard.tsx:229`; `components/integrations/M365Integration.tsx:187`; `components/integrations/M365CustomerGraphReadCard.tsx:648`; `components/integrations/M365CustomerGraphActionsCard.tsx:654`.
- 5, english text or stored codes (rule 4). Among others the state of a UniFi sync, the state of a Huntress incident and "Failed to load connection". `components/integrations/unifi/ControllersCard.tsx:88`; `components/integrations/HuntressIntegration.tsx:1371`; `components/integrations/M365Integration.tsx:121,134`.
- 6, an error without Retry (rule 15). EDR, backup, Google Workspace and Microsoft 365. `components/integrations/EdrProvidersIntegration.tsx:293-297`; `components/integrations/EdrTenantMapping.tsx:120-123`; `components/integrations/BackupProvidersIntegration.tsx:207-211`; `components/integrations/M365CustomerGraphReadCard.tsx:846-850`; `components/integrations/M365CustomerGraphActionsCard.tsx:840-844`; `components/integrations/M365ActionsStaleManifestTable.tsx:139-145`.
- 7, a failed read drawn as empty (rule 15). The connection tabs read "Inactive" or "Not configured", with an empty form: Google Workspace, Pax8, QuickBooks and Xero, UniFi, SentinelOne, Huntress, Microsoft 365. The lists of Pax8, SentinelOne and Huntress read "none yet, run a sync". `components/integrations/GoogleWorkspaceIntegration.tsx:69-86,218-235`; `components/integrations/Pax8Integration.tsx:180-206,227-242,684-702,1003-1009,1086-1092`; `components/integrations/AccountingConnectionPanel.tsx:200-224,591-608`; `components/integrations/unifi/useUnifiIntegration.ts:209-224`; `components/integrations/SecurityIntegration.tsx:213-226,561,792-804`; `components/integrations/HuntressIntegration.tsx:389-404,1281-1292`; `components/integrations/M365Integration.tsx:120-136,285-297`.
- 8, no access shown as a failed load (rule 15). Accounting says "Refresh the page to try again", which never helps; the overview is blank for a person without the right to read organizations. `lib/accountingProviders.ts:117-129`; `components/integrations/IntegrationsPage.tsx:897-907`; `apps/api/src/routes/accounting/index.ts:379-386`; `components/integrations/useConnectionHealth.ts:45-54`; `components/integrations/ConnectionHealthPanel.tsx:54`.
- 9, state that is not in the address (rule 12). The open tab is in the address; the search, the filter and the page of the Huntress mapping are not. `components/integrations/IntegrationsPage.tsx:161-217`; `components/integrations/HuntressIntegration.tsx:238-240`.
- 10, rows without their organization (rule 10). EDR endpoints without a device do not say which organization they belong to. `components/integrations/EdrUnlinkedEndpoints.tsx:137-150`.
- 11, names that are plain text (rule 2). Organizations in the overview and in the mapping tables. `components/integrations/ConnectionHealthPanel.tsx:141-148`; `components/integrations/M365ActionsStaleManifestTable.tsx:194`; `components/integrations/EdrTenantMapping.tsx:230-232`.
- 12, no sorting, no pages (rule 13). All mapping tables; only Huntress has search and pages. `components/integrations/AccountingMappingWorkbench.tsx:679-690`; `components/integrations/SecurityIntegration.tsx:721-740`; `components/integrations/EdrTenantMapping.tsx:137-150`; `components/integrations/BackupProviderCustomerMapping.tsx:235-245`.
- 13, buttons the server refuses (rule 9). SentinelOne, Huntress and all backup buttons for a partner user limited to some organizations; EDR shows a read-only note instead. `components/integrations/SecurityIntegration.tsx:164-166`; `apps/api/src/routes/sentinelOne.ts:291-294`; `apps/api/src/routes/huntress.ts:388-391`; `components/integrations/BackupProvidersIntegration.tsx:21-24,125-132`; `components/integrations/EdrProvidersIntegration.tsx:170-174`.
- 14, not found by common words (rule 11). "Pax8", "QuickBooks", "Xero", "UniFi" and "Stripe" find nothing; "SentinelOne" and "Huntress" find another page. `lib/settingsCatalog.ts:128`; `lib/paletteIndex.ts:59,69`.

## Findings

### F1. On the Microsoft 365 tab, choosing an organization in the table of old consents leaves the previous organization's connection on screen under the new organization's name; Save and Disconnect then act on the new one.

- Rule: 5. Mark: Partial.
- Evidence: `components/integrations/M365ActionsStaleManifestTable.tsx:147-152`; `components/integrations/M365Integration.tsx:63-70,101-147`; `components/integrations/IntegrationsPage.tsx:843-850`; `lib/orgSwitch.ts:1-40`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: use the normal switch of organization and load the card again. Filed: . Fixed: .

### F2. When the TD SYNNEX settings cannot be read, both tabs show "Not configured" and an empty form with Save active; Save then deletes the stored customer number, e-mail and password, or clears the account number, and switches the connection off (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/TdSynnexEcExpressPanel.tsx:133-141,168-192`; `components/settings/TdSynnexSftpPanel.tsx:138-146,192-208`; `apps/api/src/services/tdSynnexEcExpress.ts:125-136,215-223`; `apps/api/src/services/tdSynnexSftpSync.ts:366-398`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry instead of the form. Filed: . Fixed: .

### F3. When the saved mappings of a UniFi controller cannot be read, every site shows "Not mapped"; "Save mappings" then deletes the stored mappings (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/unifi/useUnifiIntegration.ts:425-433,611-637`; `components/integrations/unifi/SiteMappingCard.tsx:116-156`; `apps/api/src/routes/unifi/index.ts:340-379`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: no Save until the mappings are loaded. Filed: . Fixed: .

### F4. Google Workspace and the older Microsoft 365 form say "leave blank to keep the stored" key or secret, but every save without it is refused.

- Rule: 9. Mark: Fail.
- Evidence: `components/integrations/GoogleWorkspaceIntegration.tsx:49-54,100-107,346-350`; `apps/api/src/routes/google.ts:45-52`; `components/integrations/M365Integration.tsx:101-105,464-470`; `apps/api/src/routes/m365.ts:51-54`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: keep the stored value when the field is left out. Filed: . Fixed: .

### F5. Google Workspace shows a green "Active" also when Breeze's own check has found the connection broken; the overview says the opposite.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/GoogleWorkspaceIntegration.tsx:218-222`; `apps/api/src/routes/google.ts:53-64`; `apps/api/src/services/connectionHealth/googleProbe.ts:227-232`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: return the result of the check and show "Needs attention". Filed: . Fixed: .

### F6. With all organizations selected, Google Workspace shows a raw error about a missing organization, "Inactive" and an empty form.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/GoogleWorkspaceIntegration.tsx:57-74,218-235`; `apps/api/src/routes/google.ts:67-70`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `OrgRequiredState`. Filed: . Fixed: .

### F7. With one organization selected, the Pax8 tab, marked partner-wide, lists only that organization's subscriptions without saying so, and says "No subscriptions yet. Run a sync" when it has none.

- Rule: 10. Mark: Partial.
- Evidence: `components/integrations/Pax8Integration.tsx:165-184,1086-1092`; `stores/auth.ts:1700-1701`; `apps/api/src/routes/pax8.ts:537-540`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask for all organizations, as UniFi does. Filed: . Fixed: .

### F8. Pax8 shows only the 100 subscriptions seen last, without saying there are more, and has no search.

- Rule: 13. Mark: Partial.
- Evidence: `components/integrations/Pax8Integration.tsx:165-184`; `apps/api/src/routes/pax8.ts:121-124,589-591`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: the total, search and pages from the server. Filed: . Fixed: .

### F9. The overview says "All connections are healthy" also to a person who may not see the connections that have problems.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/ConnectionHealthPanel.tsx:103-118`; `apps/api/src/routes/connectionHealth.ts:56-63`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: "No problems in the connections you can see". Filed: . Fixed: .

### F10. When the accounts of one backup connection cannot be read, every connection says "0 unmapped customers" and "No customers discovered yet. Run a sync." (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/BackupProvidersIntegration.tsx:40-63,213-233`; `components/integrations/BackupProviderCustomerMapping.tsx:217-219,230-233`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: one load state per connection. Filed: . Fixed: .

### F11. The Microsoft 365 Read card says "Connection retest completed." in green also when the test found the connection degraded.

- Rule: 9. Mark: Fail.
- Evidence: `components/integrations/M365CustomerGraphReadCard.tsx:595-608`; `apps/api/src/routes/m365CustomerGraphRead.ts:498-530`; `components/integrations/M365CustomerGraphActionsCard.tsx:382-388`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the result as the Actions card does. Filed: . Fixed: .

### F12. When the Microsoft 365 consents cannot be read, the heading says no tenant is connected; on the page that confirms a tenant, every failed read is shown as "expired".

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/M365TenantSection.tsx:135-142,201-210`; `components/integrations/M365ConfirmTenantPanel.tsx:125-134,201-206`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: a neutral heading; "expired" only when the server says so. Filed: . Fixed: .

### F13. Changing the organization of a backup account deletes its stored devices and backup history at once, without a question; EDR asks first.

- Rule: 9. Mark: Fail.
- Evidence: `components/integrations/BackupProviderCustomerMapping.tsx:264-270`; `apps/api/src/services/backupProviders/mapping.ts:133-164`; `components/integrations/EdrTenantMapping.tsx:92-108`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` that names what is deleted. Filed: . Fixed: .

### F14. QuickBooks, UniFi, Stripe and Google Workspace are disconnected on one click, without a question, though stored keys and mappings go with it; Xero asks.

- Rule: 9. Mark: Fail.
- Evidence: `lib/accountingProviders.ts:35-38`; `components/integrations/AccountingConnectionPanel.tsx:664-668,946-950`; `apps/api/src/services/accounting/accountingConnectionService.ts:1360-1387`; `components/integrations/unifi/ConnectedSummaryCard.tsx:129-142`; `apps/api/src/routes/unifi/index.ts:229-243`; `components/integrations/StripePaymentsIntegration.tsx:139-159,178-188`; `components/integrations/GoogleWorkspaceIntegration.tsx:134-157,400-410`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` that names what is deleted. Filed: . Fixed: .

### F15. When a Pax8 subscription is linked to a new contract line and the link fails, pressing Link again adds a second line to the contract.

- Rule: 9. Mark: Fail.
- Evidence: `components/integrations/LinkSubscriptionPicker.tsx:132-166`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: one request for both. Filed: . Fixed: .

### F16. In an organization with more than 200 devices, an EDR endpoint cannot be linked to a device that is not in the first 200; the picker has no search.

- Rule: 13. Mark: Partial.
- Evidence: `components/integrations/EdrUnlinkedEndpoints.tsx:58-62,177-200`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: a picker that searches on the server. Filed: . Fixed: .

### F17. A search in the TD SYNNEX price file without a match says "No price rows yet. Run a sync", also when the file is loaded; at most 50 rows are shown without a word.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/TdSynnexSftpPanel.tsx:152-156,575-581`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "No match", and "First 50 shown". Filed: . Fixed: .

### F18. On SentinelOne the coverage counts are those of the organization in the header, though the tab says partner-wide, and "High/Critical" also counts solved threats.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/SecurityIntegration.tsx:200-226,644-683`; `apps/api/src/routes/sentinelOne.ts:663-688,759-762`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name the organization on the card and count open threats. Filed: . Fixed: .

### F19. A backup connection that was switched off or needs a new sign-in can still show a green "Active"; before the first sync the card shows 0 customers and 0 devices.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/BackupProviderConnectionCard.tsx:48-55,77-87,257,281-287`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the badge of the EDR card, and `MissingValue` before the first sync. Filed: . Fixed: .

### F20. A backup account nobody has decided on is labelled "keep unmapped", the words for a deliberate choice.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/BackupProviderCustomerMapping.tsx:264-298`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Not mapped yet". Filed: . Fixed: .

### F21. A UniFi controller cannot be removed or edited, though the server can remove it.

- Rule: 3. Mark: Fail.
- Evidence: `components/integrations/unifi/ControllersCard.tsx:72-96`; `apps/api/src/routes/unifi/index.ts:505`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: row actions with `ConfirmDialog`. Filed: . Fixed: .

### F22. The page has no way to disconnect Pax8 or switch it off; the server can store it as inactive, but no route deletes it.

- Rule: 3. Mark: Fail.
- Evidence: `components/integrations/Pax8Integration.tsx:684-702`; `apps/api/src/routes/pax8.ts:77-85,245-256`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Switch off, and Disconnect with `ConfirmDialog`. Filed: . Fixed: .

### F23. After "Sync now" the SentinelOne tab turns into a spinner, resets typed fields and never says how the sync ended; UniFi says "started" and keeps showing the old one.

- Rule: 9. Mark: Fail.
- Evidence: `components/integrations/SecurityIntegration.tsx:323-327,401-410`; `components/integrations/unifi/useUnifiIntegration.ts:818-829`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: wait for the result, as Pax8 and Huntress do. Filed: . Fixed: .

### F24. After a connection is repaired, the overview and the badges in the side list keep the old problem until the page is reloaded.

- Rule: 15. Mark: Fail.
- Evidence: `components/integrations/useConnectionHealth.ts:69-78`; `components/integrations/ConnectionHealthPanel.tsx:86-100`; `components/integrations/IntegrationsPage.tsx:555-560`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Refresh, and a reload after connect. Filed: . Fixed: .

### F25. In the accounting mapping the column with Confirm, Unlink and Sync is headed "Income account", and a row that is not linked shows its state as "Unlink".

- Rule: 4. Mark: Partial.
- Evidence: `components/integrations/AccountingMappingWorkbench.tsx:679-688,745-753`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Actions" and "Not linked". Filed: . Fixed: .
