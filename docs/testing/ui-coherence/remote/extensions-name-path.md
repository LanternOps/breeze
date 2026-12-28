# `/extensions/[name]/[...path]`: Extension page

- Component: `components/extensions/ExtensionPageHost.tsx`. Type: none of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the pages the extensions draw themselves; the loading of their code. The frame around them is marked here.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: the extension draws the content | code |
| 2 | Everything named is a link | n/a: the extension draws the content | code |
| 3 | An object carries its actions | n/a: the extension draws the content | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no list in the frame | code |
| 6 | One filter language | n/a: no list in the frame | code |
| 7 | A view before a page | n/a: no list in the frame | code |
| 8 | One action, one dialog | n/a: no action in the frame | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | n/a: a frame for another page | code |
| 14 | One overlay grammar | n/a: no overlay in the frame | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF2 (rule 15).

## Findings

### F1. When the list of extensions cannot be read, the page says it was not found or the extension is not enabled.
- Rule: 15. Mark: Fail.
- Evidence: the failed read sets the same state as a missing page (`components/extensions/ExtensionPageHost.tsx:73-78`), drawn by `components/extensions/ExtensionPageHost.tsx:34-46`. Verified in code.
- Cost: A. Size: S.
- Fix: a separate error state with Retry. Filed: . Fixed: .
- Belongs to: S1.

### F2. A message an extension sends as information is shown as a success.
- Rule: 9. Mark: Partial.
- Evidence: `components/extensions/ExtensionElementHost.tsx:110-116`. Verified in code.
- Cost: C. Size: S.
- Fix: a neutral toast for `info`. Filed: . Fixed: .
- Belongs to: this area.

### F3. No extension page can be found in the palette.
- Rule: 11. Mark: Partial.
- Evidence: `grep -rn -i extension components/layout/CommandPalette.tsx lib/paletteIndex.ts` finds nothing; the sidebar does list them (`components/layout/Sidebar.tsx:832-841`). Verified in code.
- Cost: B. Size: S.
- Fix: give the palette the same entries as the sidebar. Filed: . Fixed: .
- Belongs to: this area.

### F4. The frame's texts are English in every language, and every extension has the browser title "Extension".
- Rule: 4. Mark: Partial.
- Evidence: `components/extensions/ExtensionPageHost.tsx:40-43`, `components/extensions/ExtensionElementHost.tsx:52`, `components/layout/Sidebar.tsx:841`, `locales/en/pages.json:76`. Verified in code.
- Cost: C. Size: S.
- Fix: translated texts; the page's own name as the title. Filed: . Fixed: .
- Belongs to: this area.
