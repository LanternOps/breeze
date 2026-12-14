/**
 * Device-status gating policy shared by every device-action surface — the
 * bulk-action bar (#2465), the DeviceList row menu (#2426) and the grid card
 * (#2488). Owns both the action classification sets and the disabled-state
 * tooltip/hint strings.
 *
 * ## What the API actually rejects (verified, #2465)
 *
 * The obvious gate here — "skip devices that aren't online" — is WRONG, and the
 * mistake has now been made in three places in this codebase. Agent commands are
 * QUEUED, not delivered live:
 *
 *   - `POST /devices/bulk/commands` and `POST /devices/:id/commands` reject
 *     exactly one status: `decommissioned`. There is no online/offline branch.
 *   - `POST /scripts/:id/execute` has no device-status gating at all.
 *   - Commands insert as `status: 'pending'` with NO TTL and are claimed by
 *     `claimPendingCommandsForDevice` on the agent's next poll/heartbeat.
 *
 * So rebooting an OFFLINE device works — it reboots when it comes back. Filtering
 * offline devices out of the batch would DISCARD commands the backend would have
 * honoured: a capability regression, not a bugfix.
 *
 * `"Device is not online"` (#2078) is a real error, but it comes only from
 * LIVE-SESSION endpoints — terminalWs, desktopWs, tunnelWs, tunnels,
 * remote/sessions, bootMetrics. The bulk bar offers none of them. That error got
 * generalised from live sessions to queued commands as the gate was copied out of
 * DeviceActions.tsx into the row menu (#2426) and was about to be copied here.
 *
 * Hence: gate on `decommissioned` — the one status the backend truly refuses, and
 * the one the original complaint was actually about ("scripts queued against
 * devices that can never run them", i.e. retired, agent-less machines).
 *
 * ## Why this lives in its own module
 *
 * So the contract test in DeviceList.test.tsx can bind these sets to the action
 * strings the bulk bar ACTUALLY emits. Without that binding the gate has a silent
 * failure mode: add or rename a bulk action and it simply isn't gated, while every
 * existing test stays green — because a gate's only failure mode is doing nothing.
 */

// Type-only — erased at compile time, so this module still has zero RUNTIME
// imports and cannot participate in a runtime import cycle. (The type-level
// cycle with DeviceList is fine: `import type` is erased.) Keep every import in
// this module type-only. See isCommandQueueable.
import type { useTranslation } from 'react-i18next';
import type { DeviceStatus } from './DeviceList';

/**
 * Can this device still accept a QUEUED agent command?
 *
 * The single source of truth for that question — used by the DeviceList row menu,
 * the grid card (DeviceCard), the bulk bar (DevicesPage) AND the device page
 * action bar (DeviceActions, Run Script only — #13116). Keeping one named
 * predicate is the point: the false "must be online" premise spread precisely
 * because the check was re-derived by hand in each new surface (DeviceActions →
 * row menu → bulk bar).
 *
 * Takes a plain `string` rather than `DeviceStatus` so callers holding an
 * unvalidated status can call it without a cast. (Historically this also kept the
 * module import-free; the type-only imports above preserve that property
 * regardless.)
 */
export function isCommandQueueable(status: string): boolean {
  return status !== 'decommissioned';
}

/**
 * Bulk actions that dispatch an agent command, which the API refuses for a
 * DECOMMISSIONED device (it has no agent, and never will again). Every other
 * status — `offline` included — is queued and runs on reconnect, so those devices
 * deliberately stay in the batch.
 *
 * `shutdown` / `lock` / `reboot_safe_mode` have no bulk button today, but
 * runBulkAction's switch already routes them through sendBulkCommand, so they are
 * classified up front: wiring a button later must not silently skip the gate.
 *
 * `force_reboot` (#8729) is deliberately NOT a bulk action and must not become
 * one: it force-closes apps on the device, so it is one device at a time, behind
 * a typed-hostname confirmation and a step-up bound to that device. The API
 * refuses it on POST /devices/bulk/commands as well.
 *
 * `decommission` (i.e. bulk Remove) is gated here too, but for a DIFFERENT
 * reason than the agent-command actions above — read this before moving it back
 * to INTENTIONALLY_UNGATED_BULK_ACTIONS. `bulkDecommissionDevices` fires one
 * `DELETE /devices/:id` per selected device, and the API rejects that with
 * `400 Device is already decommissioned` for a device whose status is already
 * `decommissioned` — a distinct rejection from the agent-command one, but the
 * same underlying fact (`isCommandQueueable` / `status !== 'decommissioned'`
 * already answers it). Gating skips already-removed devices and proceeds with
 * the rest; it does NOT skip `offline` devices — retiring an offline (dead)
 * machine is still the intended use case, only retiring an ALREADY-retired one
 * is not. Un-gating this reintroduces the doomed-request bug (#3987 fix wave):
 * select several already-removed devices, hit "Remove Selected", and every one
 * of them 400s into a "Bulk Remove Failed" toast instead of being skipped.
 */
export const DECOMMISSION_BLOCKED_BULK_ACTIONS: ReadonlySet<string> = new Set([
  'reboot',
  'reboot_safe_mode',
  'shutdown',
  'lock',
  'run-script',
  'send-message',
  'decommission',
]);

/**
 * Bulk actions deliberately NOT gated on device status. Every one is a considered
 * exemption, not an oversight — the contract test forces any NEW bulk action into
 * one set or the other, so a future "gate everything that touches a device" sweep
 * can't quietly break them.
 *
 *   wake            — NOT gated here, on two separate grounds. Keep them apart:
 *                     (a) it must never be gated on `online` — it exists precisely
 *                         to reach a device that is NOT running. That's the trap a
 *                         "gate everything" sweep falls into; pinned by test.
 *                     (b) it is not gated on `decommissioned` either — see the NOTE
 *                         below. That one is a deferral, not a principle.
 *   maintenance-*   — a DB flag, not an agent command. (Also see the NOTE.)
 *   deploy-software — navigates to /software; sends no command from here.
 *   link-*          — DB-only topology linkage; no agent involved.
 *   compare         — navigates to /devices/compare; read-only comparison
 *                     view, sends no commands. (It shows stored metrics where
 *                     available and synthetic placeholders otherwise, so a
 *                     decommissioned device is a legitimate — if sometimes
 *                     approximate — comparison subject.)
 *   move-site       — a DB write (POST /devices/bulk/site, #9796), not an
 *                     agent command; the API refuses no device status. Its own
 *                     per-SELECTION rule (agents only, one org, at most the
 *                     cap) is {@link bulkMoveSiteBlock} below.
 *   add-to-group /  — a DB write on static-group membership (#9866), not an
 *   remove-from-group  agent command; the membership routes refuse no device
 *                     status, and removing a retired device from a group is a
 *                     legitimate cleanup. Same per-SELECTION rule as
 *                     move-site, own cap: {@link bulkGroupMembershipBlock}.
 *
 * NOTE (follow-up, deliberately out of scope): the API *also* refuses
 * `decommissioned` for bulk wake (`commands.ts:89`) and for maintenance
 * (`commands.ts:382`). So a decommissioned device in either of those batches is
 * still a doomed target today. It degrades gracefully — the API returns a
 * per-device `DECOMMISSIONED` failure and the UI surfaces a partial-failure toast,
 * rather than the silent no-op #2465 was about — so extending the skip treatment to
 * them is a real but separate behaviour change from what #2465 asked for. Flagged in
 * the PR for the maintainer rather than smuggled in here.
 */
export const INTENTIONALLY_UNGATED_BULK_ACTIONS: ReadonlySet<string> = new Set([
  'wake',
  'maintenance-on',
  'maintenance-off',
  'deploy-software',
  'link-multiboot',
  'link-vm-host',
  'compare',
  'move-site',
  'add-to-group',
  'remove-from-group',
]);

/**
 * Per-request cap of POST /devices/bulk/site. MIRRORS `BULK_SITE_MOVE_CAP` in
 * apps/api/src/routes/devices/schemas.ts — change both together. Above it the
 * bulk action is disabled with a reason; it is never chunked into several
 * requests (that would be the client loop spec Decision 5 rejected).
 */
export const BULK_SITE_MOVE_CAP = 100;

/** Why the bulk "Move to site" item is disabled for a selection. */
export type BulkMoveSiteBlock = 'no_agents' | 'mixed_org' | 'over_cap';

type MoveSiteCandidate = { orgId: string; deviceClass?: string };

/**
 * The rows a bulk site move acts on: agent devices only. A network row's id is
 * a `discovered_assets.id` and a manual row's a `manual_assets.id`; neither is
 * in `devices`, so the API would answer `not_found` for them.
 */
export function bulkMoveSiteAgents<T extends MoveSiteCandidate>(selection: readonly T[]): T[] {
  return selection.filter((d) => (d.deviceClass ?? 'agent') === 'agent');
}

/**
 * Can the bulk "Move to site" item act on this selection? `null` = yes.
 * Spec §4.4: all selected agents in ONE org (a cross-org move is
 * MoveDeviceOrgDialog's job), and no more than the API cap. Mixed orgs is
 * reported before the cap: it is the reason the user can act on first.
 */
export function bulkMoveSiteBlock<T extends MoveSiteCandidate>(selection: readonly T[]): BulkMoveSiteBlock | null {
  return oneOrgAgentSelectionBlock(selection, BULK_SITE_MOVE_CAP);
}

function oneOrgAgentSelectionBlock<T extends MoveSiteCandidate>(
  selection: readonly T[],
  cap: number,
): BulkMoveSiteBlock | null {
  const agents = bulkMoveSiteAgents(selection);
  if (agents.length === 0) return 'no_agents';
  if (new Set(agents.map((d) => d.orgId)).size > 1) return 'mixed_org';
  if (agents.length > cap) return 'over_cap';
  return null;
}

/**
 * Per-request cap of the device group membership routes (add, remove, create
 * with devices). EQUALS `BULK_GROUP_MEMBERSHIP_CAP` in @breeze/shared (a
 * literal here because this module keeps no runtime imports; the parity test
 * in bulkActionGating.groupMembership.test.ts holds them together). The
 * device-list bulk items are disabled above it with a reason, never chunked.
 */
export const BULK_GROUP_MEMBERSHIP_CAP = 500;

/**
 * Can the bulk "Add to group" / "Remove from group" items act on this
 * selection? `null` = yes. Agents only (a network or manual row's id is not a
 * `devices.id`), ONE org (a static group belongs to one org and the membership
 * API refuses a device from another), at most the cap. The groups offered are
 * narrowed further by BulkGroupMembershipDialog.
 */
export type BulkGroupMembershipBlock = BulkMoveSiteBlock;

export function bulkGroupMembershipBlock<T extends MoveSiteCandidate>(selection: readonly T[]): BulkGroupMembershipBlock | null {
  return oneOrgAgentSelectionBlock(selection, BULK_GROUP_MEMBERSHIP_CAP);
}

/**
 * Bulk actions that ONLY a removed (decommissioned) device accepts — the exact
 * inverse gate to `DECOMMISSION_BLOCKED_BULK_ACTIONS`.
 *
 * Why a third set rather than a boolean flip of the first one: the two gates
 * answer different questions. `DECOMMISSION_BLOCKED_*` is "the API refuses this
 * for a removed device, so skip those and proceed with the rest" — a per-device
 * FILTER. This one is "these buttons must not be OFFERED at all unless the whole
 * selection is removed" — a per-SELECTION visibility rule, because
 * `POST /devices/bulk/restore` and `POST /devices/bulk/permanent-delete` both
 * require `status = 'decommissioned'` and would reject every active device in a
 * mixed batch.
 *
 * The contract test in DeviceList.test.tsx forces every action the bulk bar
 * emits into exactly one of the three sets, in both selection states. Without
 * that, adding a bulk button for removed devices and forgetting to classify it
 * is silent — a gate's only failure mode is doing nothing.
 */
export const REMOVED_ONLY_BULK_ACTIONS: ReadonlySet<string> = new Set([
  'restore',
  'permanent-delete',
]);

/** What the current selection is made of, from the bulk bar's point of view. */
export type BulkSelectionKind = 'active' | 'removed' | 'mixed';

/**
 * Classify a selection so the bulk bar can offer the right menu.
 *
 * `'mixed'` deliberately gets the ACTIVE menu (see DeviceList): the removed-only
 * actions would reject every active device in the batch, whereas the active
 * actions already skip removed devices through
 * `DECOMMISSION_BLOCKED_BULK_ACTIONS`. So the mixed case degrades to "skips the
 * removed ones" rather than "fails on most of them".
 *
 * An EMPTY selection is `'active'`, not `'removed'`: `every()` on an empty array
 * is vacuously true, which would have made an empty selection offer "Delete
 * permanently". The bar is hidden at size 0 today, so this only decides the
 * instant between the last deselect and the unmount — but a vacuous truth
 * pointing at the destructive branch is not a default worth inheriting.
 */
export function classifyBulkSelection(statuses: readonly string[]): BulkSelectionKind {
  if (statuses.length === 0) return 'active';
  const removed = statuses.filter((s) => s === 'decommissioned').length;
  if (removed === 0) return 'active';
  if (removed === statuses.length) return 'removed';
  return 'mixed';
}

type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];

/**
 * Why a device is not online, one distinct string per status. Exhaustive over
 * `DeviceStatus` minus `online`: adding a status to the union fails the build
 * here rather than silently falling back to a generic tooltip.
 */
export const notOnlineTitleKeys: Record<Exclude<DeviceStatus, 'online'>, string> = {
  offline: 'deviceActions.unavailable.offline',
  maintenance: 'deviceActions.unavailable.maintenance',
  decommissioned: 'deviceActions.unavailable.decommissioned',
  quarantined: 'deviceActions.unavailable.quarantined',
  updating: 'deviceActions.unavailable.updating',
  pending: 'deviceActions.unavailable.pending',
  // A manual asset (#4622 W04) or an unprobed manual network asset (#5213)
  // never reaches a live-session gate — neither has an agent, so these actions
  // aren't offered for them at all (see DeviceList's manual Actions cell).
  // Kept exhaustive rather than silently falling back to a generic tooltip.
  unknown: 'deviceActions.unavailable.unknown',
};

/**
 * Status-accurate tooltip for anything gated on `!== 'online'` — i.e. LIVE
 * sessions (Remote Terminal, desktop, tunnels), which genuinely need a
 * connected agent. Says only why the device isn't online; it does NOT assert
 * which category the action is.
 *
 * Lives here beside `isCommandQueueable` so the row menu and the grid card render
 * the same reason; it was local to DeviceList until #2630.
 *
 * NOTE: DeviceActions.tsx (the device detail page) still carries an equivalent
 * private `unavailableTitle` switch — a third copy, not yet consolidated, and not
 * exhaustiveness-checked the way `notOnlineTitleKeys` is. (Its Run Script gate
 * uses `notQueueableTitle` from here since #13116; `unavailableTitle` still drives
 * its live-session and power/refresh gates.)
 */
export function notOnlineTitle(
  status: DeviceStatus,
  t: DeviceTranslation,
): string | undefined {
  return status === 'online'
    ? undefined
    : t(/* i18n-dynamic */ notOnlineTitleKeys[status]);
}

/**
 * Tooltip for anything gated on `isCommandQueueable` — i.e. QUEUED commands
 * (Run Script, Reboot), which the API refuses only for decommissioned devices.
 *
 * Derived from `status` rather than hardcoding the decommissioned string. Today
 * those are the same thing, but hardcoding it would escape the exhaustive
 * `notOnlineTitleKeys` guard above: add a second non-queueable status and this
 * would confidently tell users a quarantined device is "decommissioned", with
 * nothing failing the build.
 */
export function notQueueableTitle(
  status: DeviceStatus,
  t: DeviceTranslation,
): string | undefined {
  // Delegates rather than indexing the map directly: `isCommandQueueable` takes
  // a plain `string`, so it does NOT narrow `DeviceStatus` and leaves 'online'
  // in the index type. notOnlineTitle already narrows correctly.
  return isCommandQueueable(status) ? undefined : notOnlineTitle(status, t);
}

/**
 * The one-line reason shown BELOW an open action menu when any item in it is
 * gated (#2630).
 *
 * Why a visible line and not just the `title`: a `title` never renders on touch,
 * and a `disabled` button is removed from the tab order, so a keyboard or
 * screen-reader user cannot focus it to hear the reason. The disabled item is
 * wired to this text via `aria-describedby`. Same pattern as the billing
 * actions (QuoteActions/InvoiceActions), which are test-pinned under #1975.
 *
 * One line is always enough: `notOnlineTitle` is defined for EVERY non-online
 * status, and the only status that also blocks queued commands
 * (`decommissioned`) maps to the same string — so the set of distinct reasons in
 * a menu never exceeds one. The suffix names what is actually unavailable, so an
 * offline device doesn't read as though everything is blocked when only the live
 * session is.
 */
export function actionGateHint(
  status: DeviceStatus,
  t: DeviceTranslation,
): string | undefined {
  const reason = notOnlineTitle(status, t);
  if (!reason) return undefined;
  // Namespace-qualified: this module has no useTranslation() of its own, so the
  // i18n key-usage guard (src/lib/i18n/keyUsage.test.ts) would otherwise resolve
  // these against `common` and fail. The `t` handed in is already bound to
  // `devices`; the explicit prefix is redundant at runtime and required statically.
  return isCommandQueueable(status)
    ? t('devices:deviceActions.gateHint.liveSessionOnly', { reason })
    : t('devices:deviceActions.gateHint.allCommands', { reason });
}

/**
 * Bulk actions that fire immediately against the selected agents and therefore
 * need an explicit confirm (#9032): one misclick on select-all would otherwise
 * reboot, lock or wake a customer's whole fleet with only a post-hoc toast.
 *
 * Not listed, because they already have their own step before anything is sent:
 * run-script (picker, then scope-naming confirm), maintenance-on (reason
 * dialog), deploy-software (wizard), decommission / delete-manual /
 * permanent-delete (their own dialogs).
 *
 * The first four queue for offline devices, so their confirm splits the count
 * into "online now" and "queued for next check-in". wake and maintenance-off
 * have no queue semantics, so they get the count + scope only.
 */
export const CONFIRM_REQUIRED_BULK_COMMANDS: ReadonlySet<string> = new Set([
  'reboot',
  'reboot_safe_mode',
  'shutdown',
  'lock',
  'wake',
  'maintenance-off',
]);

export const QUEUEING_BULK_COMMANDS: ReadonlySet<string> = new Set([
  'reboot',
  'reboot_safe_mode',
  'shutdown',
  'lock',
]);
