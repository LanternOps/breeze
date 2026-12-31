# `/security/edr`: Endpoint Detection & Response

- Component: `components/security/EdrPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: a real provider; a real Kill, Quarantine or Rollback; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF5 (rule 12), SF7 (rule 10), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| SentinelOne | Actions run at once (F2). At most 100 rows (F3). |
| Huntress | At most 100 rows (F3). Its filters have no label. |
| Other EDR | The good example: pages with "from–to of total", a notice for a partial read, a link to the promoted incident. Only a failed read has no Retry. |

## Findings

### F1. In every language but English, a list can open on a filter that nothing matches and look empty: its first value is the translated word for "all".
- Rule: 15. Mark: Fail.
- Evidence: `components/security/HuntressIncidentList.tsx:52-57` compared at `:72-73`, `components/security/S1ThreatList.tsx:67-72` compared at `:90-91`; the server looks for that word (`apps/api/src/routes/huntress.ts:1094-1095`, `apps/api/src/routes/sentinelOne.ts:856-857`). The page starts in English and changes language after it has loaded, so the first list is right and a list opened later is wrong: the other tab, or the first one after coming back, verified in code.
- Cost: A. Size: S.
- Fix: start with the value `all`, not with its translation. Filed: . Fixed: .
- Belongs to: this area.

### F2. Kill, Quarantine and Rollback start at once, without a confirmation.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/S1ThreatList.tsx:184-200`, verified in code.
- Cost: A. Size: S.
- Fix: `ConfirmDialog` with the device and the threat. Filed: . Fixed: .
- Belongs to: this area.

### F3. The SentinelOne and Huntress lists show at most 100 rows, under a heading that gives the full number.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/S1ThreatList.tsx:88` and `:256-258`; `components/security/HuntressIncidentList.tsx:70` and `:206-208`, verified in code.
- Cost: A. Size: M.
- Fix: pages, as on the third tab. Filed: . Fixed: .
- Belongs to: this area.

### F4. With no provider connected, the page says "No SentinelOne threats found." and does not say how to connect one.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/S1ThreatList.tsx:385`; a search for `integration` in `components/security/EdrPage.tsx` finds no check, verified in code.
- Cost: B. Size: S.
- Fix: `FeatureOffState` with a link to the integration. Filed: . Fixed: #15224.
- Belongs to: S1.

### F5. "Promote to incident" does not show that a SentinelOne or Huntress finding was already promoted; the third tab does.
- Rule: 3. Mark: Partial.
- Evidence: `components/security/HuntressIncidentList.tsx:94-109`, against `components/security/OtherEdrDetectionList.tsx:216-218`, verified in code.
- Cost: B. Size: S.
- Fix: the same handling on all three. Filed: . Fixed: .
- Belongs to: this area.

### F6. A detection cannot be opened: a click on the row opens the device.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/S1ThreatList.tsx:125-127` and `components/security/HuntressIncidentList.tsx:91-93`, verified in code.
- Cost: B. Size: M.
- Fix: a drawer with the detection. Filed: . Fixed: .
- Belongs to: this area.

### F7. The filters are drawn separately on each tab; only the SentinelOne tab can filter by date, and none by organization.
- Rule: 6. Mark: Fail.
- Evidence: `components/security/S1ThreatList.tsx:273-327`, `components/security/HuntressIncidentList.tsx:224-267` and `components/security/OtherEdrDetectionList.tsx:266-314`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: this area.

### F8. Threats are listed by three pages, each with its own columns and actions.
- Rule: 1. Mark: Partial.
- Evidence: `components/security/S1ThreatList.tsx:344-365`, `components/security/VulnerabilitiesPage.tsx:416-449` and `components/security/ThreatList.tsx:407-432`, verified in code.
- Cost: B. Size: L.
- Fix: one threat list with a source filter. Filed: . Fixed: .
- Belongs to: needs a spec.

### F9. One question, which threats are open, needs three tabs here and two more pages.
- Rule: 7. Mark: Partial.
- Evidence: `components/security/EdrPage.tsx:102-137`, verified in code.
- Cost: B. Size: L.
- Fix: the same list, filtered by source. Filed: . Fixed: .
- Belongs to: needs a spec.

### F10. The numbers on a provider's strip are plain text.
- Rule: 5. Mark: Partial.
- Evidence: `components/security/OtherEdrDetectionList.tsx:91-114`, verified in code.
- Cost: C. Size: S.
- Fix: open the list on that set. Filed: . Fixed: .
- Belongs to: this area.

### F11. The page says it covers two providers, also when a third is connected.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/EdrPage.tsx:90-92`, verified in code.
- Cost: C. Size: S.
- Fix: name no provider. Filed: . Fixed: .
- Belongs to: this area.

### F12. Quarantine is a button on a row here and a selection with a bar on the Threats page.
- Rule: 8. Mark: Partial.
- Evidence: `components/security/S1ThreatList.tsx:184-200` against `components/security/VulnerabilitiesPage.tsx:380-386`, verified in code.
- Cost: C. Size: M.
- Fix: one way for one action. Filed: . Fixed: .
- Belongs to: this area.
