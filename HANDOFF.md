| Point | Result |
|---|---|
| N10: "All organizations" and Add Device | **Fixed now.** The window asks for the organization, then lists its sites. Its title names the organization. |
| N20: `TRUST_PROBATION` instead of a sentence | **Fixed now** for the command, **Generate Link** and **Download Installer**. |
| N21: nobody says that the device has arrived | **Fixed now.** The window names each device with a link. After 5 minutes without one it gives a hint and the documentation page. |
| N9: Add Device does nothing without the permission | **Fixed now on `/devices`.** The buttons on `/` and `/alerts` are left, as decided. The lines for them are below. |

Branch: `fix/add-device-first-weeks`, from `origin/fix/shared-parts-joined-23`. No pull request is open. Nothing under `apps/api` changed, and there is no migration.

## Deviations

1. **N9, the sentence for `#add-device`.** "No devices you can see yet" would be untrue when the list has devices. The address therefore shows "You don't have permission to add a device. Ask an administrator to add one." The empty page has the sentence from the brief.
2. **N9, the Add menu stays on the empty page** for a person with `devices:write`: it still offers manual and network assets, which they may add. A person with neither permission sees no button.
3. **N20, the sentence stays in the window.** The page's own notice opens behind the window, where it is easy to miss. The window says why and, when the notice has opened, that closing the window shows it. Retry stays.
4. **N20, Download Installer too.** It printed the same field.
5. **N21, both tabs.** The devices are named below either tab, not only under "Step 3", because a downloaded installer brings a device too.
6. **N21, the hint starts only when there is something to install** (a command, a link or a finished download), and starts anew with each. It does not say that nothing has come: an event can be missed while the connection is down.
7. **N10, only active and trial organizations are offered.** With none of those, the window says so and links to Organizations. Before, it asked for a site.
8. **N10, the choice is not kept** after the window closes, so the next device does not go to the former customer by mistake.
9. **Three small changes that N10 needed.** The number and expiry of a command are disabled until the site is known, because the organization's defaults would overwrite them. A change of site or organization clears "Installer downloaded". If the sites go away, no former site stays selected.
10. **Two new files** beside the window: `useAddDeviceTarget.ts` (organization and sites) and `AddDeviceArrivals.tsx` (devices and hint). `AddDeviceModal.tsx` already had 1,732 lines.

Known limit: `#add-device&site=<id>` with the header on "All organizations" asks for the organization first, then selects that site if it belongs to it. The site record switches the header before it opens this address, so only a copied or reloaded address meets this.

## Checks

All on the final code (`cb1a6ed628`).

| Check | Result |
|---|---|
| Web tests: everything in `components/devices`, `locales` and `lib/i18n`, and every web test that reads source from disk | 663 of 663 files passed; 12,554 tests passed, 1 marked todo |
| Of these, `AddDeviceModal*` and `DevicesPage*` (also run alone) | 10 of 10 files, 441 tests passed |
| `npx astro check` in `apps/web` | 6,991 files, 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |
| API, contract and integration tests | Not run: nothing under `apps/api` changed |
| The other web tests | Not run |

No count in `translationCoverage.test.ts` changed: no new text equals the English one.

**Reviewer:** one subagent, one round, five findings. Four are fixed: the hint came at once after a second download; no usable organization led to "create a site"; typed numbers were overwritten; Retry was offered after a refusal. The fifth is deviation 2, left as decided.

## Seen red

Before the change, 22 new or changed tests failed, each on the missing behaviour:

- 10 for the organization: no organization field, no name in the title, "No sites available" shown;
- 4 for the refusal: no sentence;
- 5 for the arrival: no such region;
- 3 on the page: no sentence for the address or the empty page, and the window got no events.

After the review, 4 more failed before their fixes: no usable organization, Retry after a refusal, the number and expiry fields, the second download.

## To look at in a browser

Nothing here was looked at in a browser.

1. **Organization first.** Data: a Partner Admin, two active organizations with sites, header on "All organizations". `/devices` → Add → Install agent: the window asks for the organization, lists its sites and names it in the title. Change the organization: the sites follow.
2. **Right organization.** Same data: generate a command for the second organization and run it on a test machine. The device lands in the chosen organization and site.
3. **One organization.** Data: a partner with one active organization, header on "All organizations". The window asks nothing and names the organization.
4. **A device arrives.** Data: a test machine. Keep the window open while the command runs: "NAME is connected" appears, and the link opens the device. Enroll a second one: both are named. A device of another site is not named.
5. **The hint.** Generate a command, do not run it, wait 5 minutes: "Nothing yet?" appears and the link opens "Verifying Installation".
6. **Verification pending.** Data: a partner in probation on a server that enforces the limit. Generate token, Generate Link and Download Installer each show a sentence. Close the window: the notice stands at the top of the page.
7. **No permission.** Data: a Partner Technician. Open `/devices#add-device` with devices and without: each shows the sentence, and no window opens.
8. **Small screen, keyboard, screen reader.** At 375 px with a long organization name: the title wraps and nothing is cut off. Tab reaches the organization first. A screen reader reads a device when it arrives.

## Decisions for the owner

1. **May technicians add devices?** (your D5) Not changed. If yes, it is a permission in the API and the role seed, not a change in this window. **Recommendation:** decide it before the buttons on `/` and `/alerts` are changed, because the sentence there depends on it.
2. **5 minutes until the hint.** **Recommendation:** keep it. The documentation names 60 seconds after enrollment, and the download and installation come before that.

## Lines for files of others

**`apps/web/src/components/dashboard/KpiStrip.tsx`** (N9), in the component, then around the link to `/devices#add-device`:

```tsx
import { usePermissions } from '@/lib/permissions';
const { can, permissions } = usePermissions();
const canAddDevice = can('organizations', 'write');

<p className="text-xs text-muted-foreground">
  {permissions !== undefined && !canAddDevice
    ? t('dashboard.emptyDevices.askAdministrator')
    : t('dashboard.emptyDevices.description')}
</p>
{canAddDevice && (<a href="/devices#add-device" …>…</a>)}
```

Key beside `dashboard.emptyDevices.description`, in all 8 languages: `"askAdministrator": "No devices you can see yet. Ask an administrator to add one."` The translations stand in `devicesPage.emptyNoAccess` of each `devices.json`.

**`apps/web/src/components/alerts/AlertsPage.tsx`** (N9), in the empty state `alerts-empty-no-devices`, with the same import and two constants:

```tsx
description={permissions !== undefined && !canAddDevice
  ? t('alertsPage.noDevicesAskAdministrator')
  : t('alertsPage.noDevicesInstallAgentToSeeAlerts')}
action={canAddDevice ? (<a href="/devices#add-device" …>…</a>) : undefined}
```

Key `alertsPage.noDevicesAskAdministrator` in the 8 `alerts.json`, with the same sentence.

**`apps/docs/src/content/docs/agents/installation.mdx`**

- "Pre-Configured Installers", step 2, in place of the present text: `2. Stay on the **Download Installer** tab. With **All organizations** selected in the header, choose the **Organization** first. Then choose the platform (**Windows (.msi)** or **macOS (.zip)**) and the **Site**.`
- "Linux/macOS One-Liner", step 2, at its start: `With **All organizations** selected in the header, choose the **Organization** first.`
- Same list, new step 5: `5. Keep the dialog open. It names each device of that organization and site as it enrolls, with a link to it. If nothing arrives within five minutes, it links to [Verifying Installation](#verifying-installation).`
- The window links to the heading "Verifying Installation". Keep that heading, or change the address in `AddDeviceArrivals.tsx` with it.

## Release note

**Adding a device is clearer.** With **All organizations** selected, Add Device now asks which organization the device belongs to, lists that organization's sites and names it in the title. While the window is open, it tells you when your device has connected and links to it. If nothing arrives after five minutes, it shows where to check. A company that is still being verified sees a sentence instead of a code. People who may not add devices are told on the Devices page to ask an administrator.

## Pull request text

**Title:** fix(web): Add Device asks for the organization and says when the device has arrived

**Body:**

## Summary

- **Organization first.** With "All organizations" selected, Add Device said that there were no sites and sent people to create one. It now asks for the organization, reads that organization's sites and names it in the title. The token and enrollment key requests name the chosen organization, and a late answer for another organization is dropped. With one usable organization, nothing is asked.
- **The device that arrives.** While the window is open, it names each device that enrolls in its organization and site, with a link, from the `device.enrolled` event the page already receives. Five minutes after there is something to install and no device has come, it shows a hint and a link to the documentation.
- **Real reasons.** A refusal because the partner is not verified yet, or is under review, is shown as a sentence instead of `TRUST_PROBATION`, and opens the existing notice on the page. Without `organizations:write`, the empty Devices page and the address `#add-device` say to ask an administrator.

Commands, installers, links and their lifetimes are unchanged.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Add Device window and the empty Devices page

## Type of Change

- [x] Bug fix

## Testing

663 web test files (12,554 tests) passed, `astro check` has 0 errors, and `pnpm pre-pr` passed 69 of 69. API and integration tests were not run, because nothing under `apps/api` changed. Not looked at in a browser.

- [x] Added new tests

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI statement: the Devices list page. Uses the shared `Dialog` and `EntityLink`; one select is added inside the window. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mh54sjaMXYc2Sk1ATL
