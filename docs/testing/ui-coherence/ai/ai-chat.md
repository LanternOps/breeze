# `/ai/chat`: Breeze AI chat

- Component: `components/workspace/WorkspacePage.tsx`. Type: None of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the cards that show a tool's answer, and the input itself.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, a conversation | code |
| 6 | One filter language | n/a, one search box | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | n/a, a tool page | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the list of past conversations has no Retry: `components/ai/AiConversationList.tsx:65-67`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: plain text in the chat's chips, and "Another organization" when it is not known: `components/workspace/WorkspaceSessionChips.tsx:34-49`.
- SF4 (rule 2), device names are plain text, though the page has the device's id. Here: the chip in the chat: `components/workspace/WorkspaceSessionChips.tsx:40-49`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: titles and errors `stores/workspaceStore.ts:182`, `stores/workspaceStore.ts:1031`; the date in `components/ai/AiConversationList.tsx:109`.

## Findings

### F1. After a reload, a tab whose conversation could not be read opens as a new, empty chat.
- Rule: 15. Mark: Fail.
- Evidence: the failure is only written to the console `stores/workspaceStore.ts:1403-1406`; the tab then draws the start screen `components/ai/AiChatMessages.tsx:517-567`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say that the conversation could not be read, with Retry. Filed: . Fixed: .

### F2. After a reload, a tab whose conversation was closed keeps its title but not its conversation, and nothing is said.
- Rule: 15. Mark: Fail.
- Evidence: `stores/workspaceStore.ts:1409-1412`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that it was closed, and offer to open it to read. Filed: . Fixed: .

### F3. Past conversations end at 20, both the list and the search, and the list does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/ai/useAiConversationSource.ts:15`; the server's own limit (`apps/api/src/routes/ai.ts:307-311`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Load more, or say that older ones are not shown. Filed: . Fixed: .

### F4. A past conversation says "Device" but not which one.
- Rule: 2. Mark: Partial.
- Evidence: `components/ai/AiConversationList.tsx:121-124`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the device's name. Filed: . Fixed: .

### F5. The message that a ticket was made gives its number but no link.
- Rule: 9. Mark: Partial.
- Evidence: `stores/workspaceStore.ts:1337-1354`; its words are fixed English. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a link to the ticket in the message. Filed: . Fixed: .
