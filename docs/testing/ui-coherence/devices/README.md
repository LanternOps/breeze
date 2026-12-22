# Devices

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/devices/[id]`<br>`pages/devices/[id].astro` | `DeviceDetailPage` | Record | todo | not run | – |
| `/devices/compare`<br>`pages/devices/compare.astro` | `DeviceCompare` | Overview | todo | not run | – |
| `/devices/groups`<br>`pages/devices/groups.astro` | `DeviceGroupsPage` | List | todo | not run | – |
| `/devices`<br>`pages/devices/index.astro` | `DevicesPage` | List | todo | not run | – |
| `/devices/unassigned`<br>`pages/devices/unassigned.astro` | `UnassignedDevicesPage` | List | todo | not run | – |

## Notes for the reviewer

- `/devices/network/[id]` belongs to [monitoring and discovery](../monitoring-discovery/README.md); posture and time belong to [dashboard and reports](../dashboard-reports/README.md).
- `/devices/compare` is a preview feature: it renders only while the server previews it.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S1, reach another customer's device from any page in one search, without touching the organization switcher: todo
- S4, filter devices to "has application X at version Y, on Windows", run a script on the result, and save the filter as a group from that page: todo
- S5, apply a configuration policy to that group, then edit the rule and have the policy follow: todo
- S7, queue a script for an offline device from the device's own page and see it waiting: todo
- S8, schedule the same script weekly from the dialog that runs it now: todo
- S13, define a group once for every customer and run a script or a deployment against it: todo
