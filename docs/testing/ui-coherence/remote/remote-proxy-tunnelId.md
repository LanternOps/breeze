# `/remote/proxy/[tunnelId]`: Network proxy

- Component: `components/remote/ProxyTunnelPage.tsx`. Type: none of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: a real tunnel; the proxied page itself.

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
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | n/a: opened from a network asset | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | n/a: a tool page | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF2 (rule 15), SF6 (rule 10), SF9 (rule 2).

## Findings

### F1. A tunnel that failed to start says "Session expired"; the real reason stands hidden behind it.
- Rule: 15. Mark: Fail.
- Evidence: every failed state except an untrusted certificate draws the expired overlay (`components/remote/ProxyTunnelPage.tsx:378-383`, `:555-566`) over the panel with the error (`:486-507`). Verified in code.
- Cost: A. Size: S.
- Fix: the overlay only for an idle session; the failure in its own state with its reason and Retry. Filed: . Fixed: .
- Belongs to: this area.

### F2. The badge says "Connected" as soon as the frame loads anything, also an error page.
- Rule: 15. Mark: Fail.
- Evidence: `components/remote/ProxyTunnelPage.tsx:525`; the status poll ignores a failed read (`:139`). Verified in code.
- Cost: A. Size: M.
- Fix: take "Connected" from the server's answer, and say when the status cannot be read. Filed: . Fixed: .
- Belongs to: this area.

### F3. After Close the page says the session timed out.
- Rule: 9. Mark: Partial.
- Evidence: Close sets `disconnected` (`components/remote/ProxyTunnelPage.tsx:366`), which draws the same overlay (`:378-383`, `:561-566`). Verified in code.
- Cost: B. Size: S.
- Fix: say that the session was closed. Filed: . Fixed: .
- Belongs to: this area.

### F4. The target in the header comes from the link; a link without it shows a dash.
- Rule: 12. Mark: Partial.
- Evidence: `components/remote/ProxyTunnelPage.tsx:416`, `:462`, `:496`; the address carries it (`:282-286`), although the page reads the session. Verified in code.
- Cost: C. Size: S.
- Fix: read the target and the asset from the session. Filed: . Fixed: .
- Belongs to: this area.

### F5. The page shows a tunnel id and says "tunnel" where the technician opened a device's web page.
- Rule: 4. Mark: Partial.
- Evidence: `components/remote/ProxyTunnelPage.tsx:457`, `:465-466`, `:491`, `:499-500`; the button that opens it is named by `components/devices/networkDevice/ProxyConnectPopover.tsx:307`. Verified in code.
- Cost: C. Size: S.
- Fix: name the network asset; drop the id. Filed: . Fixed: .
- Belongs to: this area.
