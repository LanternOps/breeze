# Handoff: the page of a network device and its settings for people who may only read

Branch `fix/network-device-for-readers`, from `origin/fix/shared-parts-joined-39`. No pull request is open.

| Point | State | What |
|---|---|---|
| 6. Network devices: settings, new asset, web page | **fixed now** | The settings window stays readable and locked, with one line that names the permission. Every button asks for the permission of its route. "Add network asset" on `/monitoring` stays visible, off, with the reason. |
| 21. Topology tab on `/discovery` and on a network device (the part for this package) | **fixed now** | Listed only with `topology:read`. A link to it on `/discovery` says "no access"; on a network device it shows the overview. |

Right already, seen in today's code and left alone: `ApprovalBanner`, `DangerSection`, approve, dismiss, pause, resume and "Open web UI" in `NetworkAssetRowActions`, "Add check" in `NetworkChecksSection` and `ThresholdAlertsSection`, `PhysicalPlacementCard`, `AssetCircuitCard`, and the profile, scan and baseline actions of `/discovery`.

Permissions, looked up in the routes:

| Control | Route asks for |
|---|---|
| Name, type, tags, notes, site, link, unlink, "Check now", SNMP form, pause, resume, new asset | `devices:write` |
| "Open web UI", "Other port", the button on an open port | `devices:execute` and `remote:access` |
| "Add check" in the settings | `alerts:write` |
| Topology tab | `topology:read` |

## Deviations

1. **Four commits, not two.** One for each point, one with the fixes of the review, one for a type. The commit of point 21 alone is not clean: one new test is red there (it expected a wrong name, the page was right) and `astro check` finds a type error. The third and fourth commit correct that. The history was not rewritten, because the branch was already pushed; squash the four on merge.
2. **`/monitoring` shows the button off, `DevicesPage` hides its own.** The point says "as `DevicesPage`"; "What is decided" says that the main button of a list stays visible, off, with the reason. The decision was followed.
3. **The line in the window is an own text in the look of `ReadOnlyNote`.** That part has a fixed sentence that names no permission, and it is not a file of this package. See "Lines for files of others", 1.
4. **Without SNMP a reader sees "SNMP · Not configured"**, not the form: it would show the defaults of a new setup as if they were stored.
5. **"Settings" in the header stays for everybody**, as it opens the values to read. In the row menu the same entry says "Settings" in place of "Edit monitoring settings" to a person who may not change them.
6. **A link to the map on a network device shows the overview, not "no access".** All record pages do that with the `permission` field, which the point asks for. While the permissions are not known, the overview stands there too. This only happens in a session that has none stored.
7. **Texts that only say what to do are hidden for readers** (descriptions of the sections, "Turn on SNMP…"). That a network check runs is still said.
8. `PollConfigSummary` no longer sets the address by itself when it gets no `onEdit`; no caller used that.
9. HANDOFF.md came in several commits on its branch, each with only this file, so that no push had to be forced.

## Checks

- **Web tests: 1118 of 3656 files ran, all passed** (20,724 tests passed, 1 is a `todo`). These are all tests under `components/devices`, `monitoring`, `discovery`, `networkAssets` and `settings`, under `locales` and `lib/i18n`, and every web test that reads the source from disk. They ran on the third commit. The fourth only adds a type; after it, the 40 files of `NetworkDevice*` ran again and passed (602 tests).
- **`npx astro check`: 0 errors, 0 warnings in 7177 files**, on the last commit.
- **`pnpm pre-pr`: 77 passed, 1 failed, 0 skipped**, on the last commit. The failure was `golangci-lint`, as a system header (`pcap.h`) was missing on the machine; no Go file is changed by this branch. With the header installed, the same command was run alone: 0 issues. The whole of `pre-pr` was not run again.
- **One reviewer** read the difference: 7 findings. 5 fixed in the third commit, 1 is for a file of others (below, 2), 1 left (deviation 6).

No API file was changed, so no API, contract or integration test was run.

## Seen red

- Point 6: 27 of 35 new tests, before the change, because the buttons, the open fields and the missing line were there. Three of the cases also had wrong test data, which was corrected.
- Point 21: 4 of 5 new tests on `/discovery` (the fifth is the person with the permission, green before and after) and 2 of 3 on the network device.
- Review: 5 new tests, red on the state before the fixes.
- 11 existing test files needed a signed-in person with all permissions in their mocks, as the parts now ask; `DiscoveryPage.siteMap.test.tsx` needed `topology:read`. No expectation in them was changed.

## To look at in a browser

Nothing was looked at in a browser. Data: one approved network asset with SNMP set up and a found web page, one without SNMP, one that is linked to a managed device.

1. Partner Viewer, `/devices/network/<id>`: no "Check now", "Edit", "Manage this link", "Open web UI" or "Other port"; the header is not left with a gap.
2. The same, "Settings", all four sections: one line at the top, the fields look locked and can still be read, also in dark mode. With the Tab key: the sections on the left and "close" can be reached.
3. The same at 375 px wide: the line wraps, the sections can be scrolled sideways, and the content below is still high enough to read.
4. The same on the asset without SNMP: "SNMP · Not configured" under Monitoring; the health card on the overview has no button and does not look broken.
5. Partner Technician: "Open web UI" depends on `devices:execute` and `remote:access`; "Check now" and every field stay closed.
6. Partner Viewer, `/monitoring`: "Add network asset" is grey; the reason shows on hover and is read out on focus. `/monitoring#add-network-asset` shows the line above the list and no form.
7. A role with `devices:read` without `topology:read`: no Topology tab on `/discovery` and on the network device; `/discovery#topology` says "no access" and the other tabs work.
8. Partner Admin: everything as before, with the save of a name and of SNMP, a link, an unlink and "Check now".
9. German and Turkish: the line in the window and the reason of the button fit.

## Decisions for the owner

1. **"Add network asset" on two pages.** Off with a reason on `/monitoring`, hidden on `/devices`. Recommendation: on `/devices` leave it hidden, as it is one entry of a menu there.
2. **A link to a tab of a record without the right to it.** Recommendation: leave the fallback to the first tab, or change it once for all record pages in `RecordPage`, not on this page alone.

## Lines for files of others

1. `apps/web/src/components/settings/PermissionFieldset.tsx`: let `ReadOnlyNote` take its own sentence, then the window can use it:
   ```tsx
   export function ReadOnlyNote({ allowed, className = 'mb-4', text }: { allowed: boolean; className?: string; text?: string }) {
     …
     {text ?? t('permissionFieldset.readOnly')}
   ```
2. `apps/web/src/components/devices/AddNetworkAssetModal.tsx`, the step after a website was added: "Add HTTP check" leads to an editor that asks for `alerts:write`. Import `usePermissions` from `@/lib/permissions`, then:
   ```tsx
   const mayAddCheck = usePermissions().can('alerts', 'write');
   …
   {mayAddCheck && <button … data-testid="asset-post-create-add-http-check" …>}
   ```
3. `apps/docs/src/content/docs/features/discovery.mdx`, "Reachability header", last sentence: "A **Check now** button triggers an on-demand probe. It needs the `devices:write` permission."
4. `apps/docs/src/content/docs/features/discovery.mdx`, after that paragraph: "**Settings** opens for everyone who can see the device. Without `devices:write` the values can be read but not changed."
5. `apps/docs/src/content/docs/features/remote-access.mdx`, step 2 of "Open Web UI", after "…that the network scan found.": "The button needs the `devices:execute` and `remote:access` permissions."
6. `apps/docs/src/content/docs/features/network-monitors.mdx`, "All organizations": "**Add network asset** also needs the `devices:write` permission; without it the button is off and says so."
7. `apps/docs/src/content/docs/features/network-topology.mdx`, below the table of permissions: "Without `topology:read` the **Topology** tab is not listed in Discovery or on a network device."

## Release note

People who may only view network devices can now read a device's settings without being offered changes that are refused. Buttons such as **Check now**, **Open Web UI** and **Save** appear only with the permission for them, and the **Topology** tab appears only for roles that can view the map.

## Pull request text

**Title:** fix(web): network devices for people who may only read

## Summary

- The settings of a network device stay readable and locked for a person who may not edit devices, with one line that names the permission.
- "Check now", "Open web UI", link, pause polling, "Add check" and every Save are offered only with the permission of their route. "Add network asset" on `/monitoring` stays visible, off, with the reason.
- The Topology tab on `/discovery` and on a network device is listed only with `topology:read`; a link to it on `/discovery` says "no access".

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the page of a network device, `/monitoring` and `/discovery`

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: for each point a person with the permission, one without it, and permissions that are not known yet
- [x] Tests of the changed folders, `astro check` and `pnpm pre-pr`
- [ ] Manual testing: not done in a browser

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Touches `*Settings*` components: no setting is added or moved. Home, level and resolver stay; places where it is configured: 1 before, 1 after.
- [x] Changes pages in `apps/web`: record page (network device), list page (`/monitoring`), tab page (`/discovery`). Shared parts: `RecordPage`, `PermissionFieldset`, `useMayChange`, `OverflowTabs`, `AccessDenied`, `LoadErrorState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDzywwE1S8Wg6gJq4U
