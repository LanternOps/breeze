# Handoff: PR 14951, merge with main

https://github.com/LanternOps/breeze/pull/14951 (branch `fix/14797-14841-approve-and-held-removal`, pushed once). Only merges: no change to the reviewed behaviour. Not merged into `main`, no issue closed.

## `loadDeviceHierarchies`

One function is left, main's (#14940). `services/deviceHierarchy.ts` is identical to `main`:

```ts
export async function loadDeviceHierarchies(deviceIds: readonly string[], executor: DbExecutor = db): Promise<DeviceHierarchy[]> {
  if (deviceIds.length === 0) return [];
  return (await hierarchyQuery(executor).where(inArray(devices.id, [...deviceIds]))).map(toHierarchy);
}
```

Mine had the same name, parameters and return type, read the same columns through the same joins, and also left out a device that is not visible. So **`services/maintenanceWindowBatch.ts` needed no edit**: it already calls the function this way, in batches of 500, and a device that is not visible stays absent from its answer.

`parkedFanout.contract.test.ts`: main's text, with one caller added to its list: "and services/maintenanceWindowBatch.ts, which reads by id the devices of uninstall commands that are already queued".

## Other conflicts

- `docs/agents/ui-coherence.md`: `main` moved again during the checks, so it was merged a second time. Both sides had added glossary rows in one place; all are kept.
- `docsIndex.json` was regenerated: no conflict, no difference. `next-release-draft.md` did not conflict.

## Checks, after the second merge

| Check | Result |
|---|---|
| Integration: removal, keep removing, inventory bulk, removal column, device hierarchy, policy set (with 14940's batch file), execution groups, 14940's callers (`monitorScriptTickReads`, `securityScanPolicyWinners`), command claims and delivery | 34 files, 793 passed |
| API unit: the same areas, monitors and security scan | 156 files, 2973 passed |
| Source-scanning tests in `src/__tests__` | 50 files, 679 passed |
| Web: software, device list, i18n, guards | 175 files, 2673 passed, 1 todo |
| Suite map | 26 passed |
| `pnpm pre-pr` | 60 passed, **1 failed**: API typecheck, out of memory |

The source half of the API typecheck passed, and so did the 23 test files this branch changes, on their own. The half with all test files is left to CI.

## Not verified

- CI of this push.
- The PR body was not edited, so its counts are those of the third round.

Refused calls: none.
