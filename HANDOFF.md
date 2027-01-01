# Network asset: actions and sentences that are true

Branch: `fix/network-asset-actions-true`, on `fix/shared-parts-joined-15` at `edf514efbf`. No pull request was opened, as asked; title and text are under "Pull request text".

| # | page | finding | result | note |
|---|---|---|---|---|
| 8 | asset record, Settings → Danger | Delete promises what the server refuses | fixed | The question reads the checks first (`GET /monitors?assetId=…&includeRetired=true`), names them, links their monitors and takes no name. The line about checks is gone. A refusal reads "Not deleted: network checks are bound to this asset." and opens the question again with the checks. |
| 9 | asset record, Settings → Monitoring | Pause and Disable are the same | fixed | "Disable SNMP monitoring", its question, its request function and its texts are gone. Pause and Resume act at once. |
| 9 | Discovery → Assets | the same, row menu | fixed | `NetworkAssetRowActions.tsx`, drawn by `NetworkAssetListView.tsx` |
| 9 | Network → Assets | the same, row menu | fixed | same component, through `MonitoringAssetsDashboard.tsx` |
| 9 | Printers | the same, row menu | fixed | same component, through `PrintersPage.tsx` |
| 10 | asset record, banner | "nothing is monitored yet" | fixed | "Pending approval: not in Devices & Assets yet." The list takes approved assets only (`apps/api/src/routes/devices/network.ts`). |
| 10 | asset record, Settings → Danger | the same sentence | fixed | same words |
| 12 | asset record, banner | Approve and Dismiss follow the permission | fixed | Not offered without `devices:write`, which the routes ask for. The banner stays. |
| 12 | asset record, Settings → Danger | Approve, Dismiss and Delete follow the permission | fixed | Not offered; the approval is still explained. |
| 25 | Discovery → Network changes, row | "Ack" | fixed | "Acknowledge". The bulk bar and the dialog said it already (`NetworkChangeList.tsx`, `AcknowledgeChangesDialog.tsx`, `NetworkChangeDetailModal.tsx`). |
| 25 | Network changes, details | linked device is text | fixed | `EntityLink` with its name; "Open device" when the name cannot be read, never an id. |
| 25 | Network changes, details | type reads `access_point` | fixed | words of `typeConfig`. The before/after table had them already (`NetworkChangeStates.tsx`). |

Nothing was fixed already, nothing was left.

- 8: **closed**
- 9: **closed**
- 10: **closed**
- 12: **closed**
- 25, only the two parts of this brief: **closed**

All of this was checked in the code and by tests, not in a browser.

## Deviations

- 8: the brief proposed the text on the refusal only. The checks can be read before, by name, so the question says it before a name is typed. The refusal stays for what was bound meanwhile or could not be read.
- 8: a retired check is named without a link, because its monitor no longer exists.
- 12: the permission is asked in `ApprovalBanner.tsx` and `DangerSection.tsx` themselves, so `NetworkDeviceDetailPage.tsx` did not change.
- `assetNameWithAddress.ts` was deleted: only the removed questions used it.
- Tests in `components/monitoring` and `components/networkAssets` named the removed entry and were changed.
- Translations of the same control: French had two words for Acknowledge, Turkish said "thank you". Both now have one right word, also in the title, the notes field and the errors.
- Docs: besides the two pages that name "Disable SNMP monitoring" (`network-monitors.mdx`, `snmp.mdx`) also `printer-supplies.mdx`, and `discovery.mdx` ("Ack"; it also said that network monitors are deleted with the asset).

## What to look at in a browser

1. An asset with one active network check that a monitor manages: record → Settings → Danger → Delete asset. The title is "This asset can't be deleted", the check is a link to its monitor, there is no field to type in.
2. The same with a retired check: "(retired)" after the name, no link.
3. An asset without checks: the list has four lines, none about checks; the field has the focus; typing the name enables Delete.
4. Open 3, bind a check to the asset in a second window, then delete: the message in words, and the question opens again with the check.
5. An asset with active SNMP polling: row menus on Discovery → Assets, Network → Assets and Printers, and Settings → Monitoring. Pause polling only; no question; Resume follows.
6. A pending asset that is polled: banner on the record and the text in Settings → Danger.
7. Record 6 as a person with `devices:read` only: banner without buttons, Danger without buttons.
8. Discovery → Network changes, an unacknowledged change: row menu "Acknowledge". Details of a change of an access point with a linked device: "Access Point", and the device is a link.
9. 1, 7 and 8 at 390, 1024 and 1280 px.

## Checks

| check | result |
|---|---|
| web tests of `components/{devices,discovery,networkAssets,monitoring,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk | 901 of 901 files, 16,151 passed, 1 todo |
| `pnpm pre-pr`, complete | 68 passed, 0 failed, 0 skipped; ESLint, `astro check` and the API, docs and shared type checks are in it |
| docs search for the renamed and removed controls | four pages changed, none left |

Both ran after the last code change. API tests and contract tests were not run: nothing under `apps/api` changed.

Refused calls: none.

Seen red first, for the expected reason: 32 tests in 12 files (old sentences, the raw code, the buttons, the second entry, "Ack", no link, `access_point`).

Review run: in-session reviewer subagent. No correctness bug. It found two docs pages that still named the removed entry, advice to "dismiss instead" on a pending asset that is on no list, an answer that was not read out to screen readers, leftover translations and a weak test. All were fixed, and the affected tests run again.

## Not verified

- Nothing was looked at in a browser; the widths were not measured.
- Playwright was not run. No spec uses a control that was removed or renamed.
- The whole web suite and the API suites were left to CI.

## For the next waves

- `EntityLink` has no kind for a monitor. In `components/shared/EntityLink.tsx`: `monitor: '/alerts/monitors'`. Until then the question and `NetworkChecksSection.tsx` write the link by hand.
- `apps/api/src/data/docsIndex.json` was not rebuilt, since nothing under `apps/api` was to change. Four docs pages changed.
- Settings → Monitoring: Pause and Resume read the section again and replace what was typed there and not saved. It was so before and is not part of these findings.

## Decisions for the owner

1. An asset whose only checks are retired can never be deleted, and nothing in the product frees it. Recommendation: keep the refusal for now, since Dismiss takes it off the lists; if it is asked for, let the API detach retired checks when their asset is deleted.

One private note for the orchestrator: `apps/web/src/components/devices/networkDevice/settings/` (`IdentitySection.tsx`, `MonitoringSection.tsx`, `LinkSection.tsx`).

## Release note

Deleting a network asset now tells you beforehand which network checks keep it from being deleted, with a link to each one's monitor. "Disable SNMP monitoring" is gone because it did the same as **Pause polling**, and a pending asset no longer claims that nothing is monitored.

## Pull request text

Title: `fix(web): network asset actions say what the server does`

```markdown
## Summary

- **Delete asset** names the network checks that keep an asset before the name is typed, links their monitors, and no longer lists checks as removed. A refusal by the server is said in words and opens the question again with the checks.
- **Pause polling** and **Resume polling** are the one way to stop and start SNMP polling, on the record and in the row menus of Discovery, Network and Printers. "Disable SNMP monitoring" sent the same request and is gone.
- The approval banner says "Pending approval: not in Devices & Assets yet."
- Approve, Dismiss and Delete on the record are offered to people with `devices:write`, as in the row menu. The banner stays for everybody.
- Network changes say **Acknowledge** in the row, the bulk bar and the dialog. The details link the linked device and show the asset type in words.
- All 8 locales and four docs pages follow.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the network asset record, the row menu of network assets, the network changes list

## Type of Change

- [x] Bug fix

## UI statement

- Page types: record (network asset) and list (network changes). No new page.
- Shared parts: `ConfirmDialog`, `ActionMenu`, `ObjectList`, `EntityLink`, `runAction`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. One question fewer.
- Settings (rule 9): no setting added. SNMP polling had two controls in the asset's settings and now has one.
- New nouns: none.

## Testing

- [x] Added new tests. 32 tests were seen failing before the change.
- `npx vitest run` over `components/{devices,discovery,networkAssets,monitoring,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk: 901 of 901 files, 16,151 tests passed, 1 todo.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped (lint, `astro check` and the API, docs and shared type checks are in it).
- Left to CI: the rest of the web suite, the API suites, Playwright.

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- Playwright was not run. No spec uses a control that was removed or renamed.
- `apps/api/src/data/docsIndex.json` was not rebuilt.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MipMeWx4podC92B7vw
```
