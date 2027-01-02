## State

Working: lists 1 and 2 walked (light, dark at 360 px, German), lists 3 to 11 still to come.

# Fifth walk: devices, networks, lists and paper

Read only, on `fix/shared-parts-joined-69` at `82465f199d`. No product code is changed.

| List | Steps | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| `a-chosen-device-says-whose` | 9 | 7 | 1 (step 8, in part) | 1 (step 7: needs a real helper) |
| `after-a-part-was-refused` | 7 | 6 | 1 (step 1, with a really removed device) | 0 |

## Findings so far

**1. Devices: after a refused restart the message says "still selected", but nothing is.** Two devices ticked, one of them removed by a colleague meanwhile, then "Reboot". The message ends with "The one that failed is still selected."; the row has left the list, nothing is ticked and the bar is gone. `apps/web/src/components/devices/DevicesPage.tsx`, near line 1543. Size S.

**2. Security scans: two scans of devices with the same name read the same.** `/security/scans`, "Active scans": the organization is cut before the part in which two long names differ; the whole name stands only in the hover text. `apps/web/src/components/security/FleetScans.tsx` (`ScanDevice`). Size S.

**3. Answer of a script run: "Skipped" stands twice.** "Skipped  Skipped: device is in a maintenance window", German alike. `apps/web/src/locales/*/scripts.json`. Size S.
