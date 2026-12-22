# Remote access and leftovers

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/endpoint-messages`<br>`pages/endpoint-messages.astro` | `EndpointMessagesPage` | List | todo | not run | – |
| `/extensions/[name]/[...path]`<br>`pages/extensions/[name]/[...path].astro` | `ExtensionPageHost` | None of the four | todo | not run | – |
| `/remote/files/[deviceId]`<br>`pages/remote/files/[deviceId].astro` | `RemoteFilesPage` | None of the four | todo | not run | – |
| `/remote/files`<br>`pages/remote/files/index.astro` | `RemoteDeviceLauncherPage` | List | todo | not run | – |
| `/remote`<br>`pages/remote/index.astro` | `RemoteAccessPage` | Overview | todo | not run | – |
| `/remote/proxy/[tunnelId]`<br>`pages/remote/proxy/[tunnelId].astro` | `ProxyTunnelPage` | None of the four | todo | not run | – |
| `/remote/quick-support`<br>`pages/remote/quick-support.astro` | `QuickSupportPage` | List | todo | not run | – |
| `/remote/sessions`<br>`pages/remote/sessions.astro` | `SessionHistoryPage` | List | todo | not run | – |
| `/remote/terminal/[deviceId]`<br>`pages/remote/terminal/[deviceId].astro` | `RemoteToolsPage` | None of the four | same as `remote-tools.md` | not run | – |
| `/remote/terminal`<br>`pages/remote/terminal/index.astro` | `RemoteDeviceLauncherPage` | List | same as `remote-files.md` | not run | – |
| `/remote/tools`<br>`pages/remote/tools.astro` | `RemoteToolsPage` | None of the four | todo | not run | – |
| `/remote/vnc/[tunnelId]`<br>`pages/remote/vnc/[tunnelId].astro` | `VncViewerPage` | None of the four | todo | not run | – |

## Notes for the reviewer

- Never open a real session to a customer device for a mark.
- `/remote` is four link cards with no counts. Overview is the nearest type.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/remote/quick-support`: List, not None of the four. Reason: the support sessions, with a button for a new one; the session itself opens in the desktop viewer.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S9, from a printer row, open the printer's own web page through the proxy: todo
