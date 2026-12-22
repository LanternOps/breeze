# `/remote/vnc/[tunnelId]`: VNC remote desktop

- Component: `components/remote/VncViewerPage.tsx`. Type: none of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: a real session. The viewer is `components/remote/VncViewer.tsx`; the behaviour of its library was read in version 1.7.0.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: one session, no list | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a: one session, no list | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no list | code |
| 6 | One filter language | n/a: no list | code |
| 7 | A view before a page | n/a: no list | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | n/a: opened from a device | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | n/a: a tool page | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF2 (rule 15), SF4 (rule 4), SF6 (rule 10), SF9 (rule 2).

## Findings

### F1. A wrong password ends as "Failed to connect", without a word about the password.
- Rule: 9. Mark: Fail.
- Evidence: the viewer prepares the reason (`components/remote/VncViewer.tsx:176-186`), but the library then reports a lost connection, which overwrites it (`:136-153`), and the page replaces the viewer with its own text (`components/remote/VncViewerPage.tsx:187-190`, `:247-258`). Read from the code, not tried. Verified in code.
- Cost: A. Size: S.
- Fix: pass the reason to the page and offer the password again. Filed: . Fixed: .
- Belongs to: this area.

### F2. When a session drops, the page goes to Remote access without a word.
- Rule: 9. Mark: Fail.
- Evidence: `components/remote/VncViewerPage.tsx:192` leads to `:104-112`; the viewer's own error line (`components/remote/VncViewer.tsx:491-495`) is gone before it can be read. Verified in code.
- Cost: A. Size: S.
- Fix: stay, say that the connection was lost, offer Reconnect. Filed: . Fixed: .
- Belongs to: this area.

### F3. Back and Disconnect lead to Remote access, not to the device.
- Rule: 2. Mark: Fail.
- Evidence: `components/remote/VncViewerPage.tsx:111`, `:215`. Verified in code.
- Cost: B. Size: S.
- Fix: back to the device. Filed: . Fixed: .
- Belongs to: this area.

### F4. A clipboard that could not be sent is not reported.
- Rule: 9. Mark: Fail.
- Evidence: `components/remote/VncViewer.tsx:332-342`. Verified in code.
- Cost: B. Size: S.
- Fix: a toast for both outcomes. Filed: . Fixed: .
- Belongs to: this area.
