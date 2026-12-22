# Monitoring and discovery

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/devices/network/[id]`<br>`pages/devices/network/[id].astro` | `NetworkDeviceDetailPage` | Record | todo | not run | – |
| `/discovery`<br>`pages/discovery/index.astro` | `DiscoveryPage` | List | todo | not run | – |
| `/monitoring`<br>`pages/monitoring/index.astro` | `MonitoringPage` | List | todo | not run | – |
| `/monitoring/printers`<br>`pages/monitoring/printers.astro` | `PrintersPage` | List | todo | not run | – |
| `/onedrive`<br>`pages/onedrive.astro` | `OneDriveFleetPage` | List | todo | not run | – |

## Notes for the reviewer

- `DiscoveryPage` holds the network map, assets and changes as tabs.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: todo
- S9, from a printer row, open the printer's own web page through the proxy: todo
