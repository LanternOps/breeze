import { semverCompare } from './semverCompare';

/**
 * OEM vendor-update command (Dell, Surface, HP, Lenovo): the vocabulary and the agent version gate,
 * shared by the API and the web console so they cannot drift. The wire shapes live in
 * validators/oemUpdates.ts. The agent's Go types will mirror these JSON shapes in a later wave.
 */

/**
 * First agent release that ships the OEM update command. Set when the contract was added; move it
 * if that release slips.
 */
export const OEM_UPDATE_MIN_AGENT_VERSION = '0.127.0';

/**
 * Whether an agent version can run the OEM update command. Fails CLOSED: an empty, missing, `dev`
 * or otherwise unparseable version is unsupported. A prerelease of the minimum counts as the minimum.
 */
export function agentSupportsOemUpdates(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), OEM_UPDATE_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

/**
 * First agent release that handles `oem_update_release` (hand a vendor tool's own update schedule
 * back). Set when the contract was added; move it if that release slips.
 */
export const OEM_UPDATE_RELEASE_MIN_AGENT_VERSION = '0.127.0';

/** Whether an agent can run `oem_update_release`. Fails CLOSED, like `agentSupportsOemUpdates`. */
export function agentSupportsOemUpdateRelease(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), OEM_UPDATE_RELEASE_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

/**
 * First agent release that honours `deadlineAction: 'hold'` on `schedule_reboot`. An older agent
 * ignores the key and would force the reboot at the deadline. Set when the contract was added; move
 * it if that release slips.
 */
export const OEM_REBOOT_HOLD_MIN_AGENT_VERSION = '0.127.0';

/** Whether an agent honours the reboot hold. Fails CLOSED. */
export function agentSupportsOemRebootHold(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), OEM_REBOOT_HOLD_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

export const OEM_LANES = ['dell', 'surface', 'hp', 'lenovo'] as const;
export type OemLane = (typeof OEM_LANES)[number];

/**
 * Lanes whose vendor tool cannot honour a policy's blocked update IDs (#12265). Dell: DCU's
 * `-localblockedswb` is valid only on `/configure`, and blocking a release that way makes DCU
 * offer a different package for the same component, so the agent refuses any Dell run that
 * carries a blocked ID (`blocked_ids_unsupported`). The policy validator rejects a blocklist for
 * these lanes, and the scheduler sends no run for one already stored.
 */
export const OEM_LANES_WITHOUT_BLOCKED_UPDATE_IDS: readonly OemLane[] = Object.freeze(['dell']);

export function oemLaneHonoursBlockedUpdateIds(lane: OemLane): boolean {
  return !OEM_LANES_WITHOUT_BLOCKED_UPDATE_IDS.includes(lane);
}

/** What a device shows for vendor updates, in the order the fleet tab lists them. */
export const OEM_DISPLAY_STATES = [
  'up_to_date',
  'overdue',
  'failing',
  'not_supported',
  'not_managed',
  'waiting_for_reboot',
  'reboot_overdue',
] as const;
export type OemDisplayState = (typeof OEM_DISPLAY_STATES)[number];

export const OEM_CATEGORIES = ['bios', 'firmware', 'driver', 'application'] as const;
export type OemCategory = (typeof OEM_CATEGORIES)[number];

/**
 * Per lane, the categories that need a restart Breeze controls (spec 4.5). A run without
 * restart control (policy Restart "Never restart", Run now "Leave reboot to me") sends none of
 * them, and the agent refuses them (`no_reboot_control`).
 *
 * BIOS and firmware write the machine's firmware, on every lane. Dell adds drivers and vendor
 * applications (decision 2026-12-20, #14673): Dell Command | Update restarts the device by itself
 * after an install that needs one when nobody is signed in, even when Breeze starts it with
 * `-reboot=disable`, so every Dell run is treated as one that restarts the device.
 *
 * The agent keeps its own copy per lane (`SkippedForNoReboot`). The generated fixture
 * `fixtures/oem-restart-controlled-categories.json` pins the two together: the TS suite fails
 * when it is stale, and the Go contract test fails when a lane differs from it.
 */
export const OEM_RESTART_CONTROLLED_CATEGORIES: Readonly<Record<OemLane, readonly OemCategory[]>> = Object.freeze({
  dell: Object.freeze(['bios', 'firmware', 'driver', 'application'] as const),
  surface: Object.freeze(['bios', 'firmware'] as const),
  hp: Object.freeze(['bios', 'firmware'] as const),
  lenovo: Object.freeze(['bios', 'firmware'] as const),
});

/** Whether installing this category on this lane needs a restart Breeze controls. */
export function oemCategoryNeedsRestartControl(lane: OemLane, category: OemCategory): boolean {
  return OEM_RESTART_CONTROLLED_CATEGORIES[lane].includes(category);
}

/** True for a lane where nothing can run without restart control (Dell). */
export function oemLaneNeedsRestartControlForEveryCategory(lane: OemLane): boolean {
  return OEM_CATEGORIES.every((category) => oemCategoryNeedsRestartControl(lane, category));
}

/**
 * How long before its window closes a scheduled run must have started, on a lane whose
 * vendor tool restarts the device by itself (Dell; decision 2026-12-21, #14713): the
 * 110 minutes the agent allows one run (`maxRunDuration`, agent/internal/oemupdates/
 * runner.go), plus 10 for the tool to restart the device afterwards. Not a hard stop:
 * the agent lets an install that may be writing firmware finish, on Dell every install,
 * up to 3 hours (`flashguard.MaxTTL`). A shared test reads the agent's figure and fails
 * when the two part.
 */
export const OEM_VENDOR_RESTART_RESERVE_MINUTES = 120;

/** The shortest maintenance window, in whole hours, that leaves this lane any time to start a run. */
export function oemMinWindowHours(lane: OemLane): number {
  return oemLaneNeedsRestartControlForEveryCategory(lane)
    ? Math.floor(OEM_VENDOR_RESTART_RESERVE_MINUTES / 60) + 1
    : 1;
}

/** Whether a policy's window is too short for this lane, so that none of its scheduled runs is sent. */
export function oemWindowTooShort(lane: OemLane, windowHours: number): boolean {
  return windowHours < oemMinWindowHours(lane);
}

/**
 * Why a policy that turns a lane on sends its devices no run, when no date and no gate
 * would change that:
 * - `restart_never`: Restart is "Never restart", and every category it asks for needs a
 *   restart Breeze controls.
 * - `window_too_short`: see `oemMinWindowHours`.
 * And one that a Breeze release changes:
 * - `vendor_not_available`: Breeze runs no category of this manufacturer yet.
 */
export const OEM_NOT_RUN_REASONS = ['restart_never', 'window_too_short', 'vendor_not_available'] as const;
export type OemNotRunReason = (typeof OEM_NOT_RUN_REASONS)[number];

export const OEM_OUTCOMES = [
  'success',
  'success_reboot_required',
  'no_updates',
  'partial',
  'failed',
  'not_supported',
  'tool_unavailable',
  'blocked_on_battery',
  'blocked_reboot_pending',
  'blocked_no_recovery_key',
  'retry_later',
  'interrupted',
] as const;
export type OemOutcome = (typeof OEM_OUTCOMES)[number];

/**
 * `errorCode`s an agent reports, with outcome `tool_unavailable`, when the vendor tool is not
 * configured the way the lane requires, so the agent neither installs nor starts it (#12267:
 * Dell Command | Update must be in manual-updates mode, or two schedulers update firmware on one
 * machine). Agent: dell_schedule.go.
 *
 * They ride on `errorCode` rather than a new outcome because the result's outcome enum and its
 * object are strict: an older API would reject an unknown outcome or field from a newer agent,
 * while `errorCode` is any identifier. An older agent never sends them.
 *
 * - `vendor_schedule_not_manual`: the tool's own schedule is not manual updates (absent, which is
 *   the automatic default, `Auto`, `Daily`, `Weekly`, `Monthly`, or a value it cannot read as one).
 * - `vendor_schedule_policy_not_manual`: a policy value for the tool sets something else.
 * - `vendor_schedule_unreadable`: the registry could not be read.
 * - `vendor_schedule_policy_unknown`: one of the tool's policy roots (the default one, or the Dell
 *   Client Device Manager one) exists, but no `ScheduleMode` of exactly `ManualUpdates` was found
 *   where the agent looks under it. The policy layout is undocumented, so the agent refuses rather
 *   than risk running beside a second scheduler.
 * - `vendor_tool_not_installed`: the tool is not installed. The agent does not install it, because a
 *   fresh install schedules its own updates.
 *
 * The order is compared by an agent-side parity test: append, never reorder.
 */
export const OEM_TOOL_CONFIG_ERROR_CODES = [
  'vendor_schedule_not_manual',
  'vendor_schedule_policy_not_manual',
  'vendor_schedule_unreadable',
  'vendor_schedule_policy_unknown',
  'vendor_tool_not_installed',
] as const;
export type OemToolConfigErrorCode = (typeof OEM_TOOL_CONFIG_ERROR_CODES)[number];

export function isOemToolConfigErrorCode(code: string | null | undefined): code is OemToolConfigErrorCode {
  return typeof code === 'string' && (OEM_TOOL_CONFIG_ERROR_CODES as readonly string[]).includes(code);
}

/**
 * Why a run's BIOS item reads failed after its restart (#14541): the BIOS version the
 * agent read after the restart is the one from before the run.
 * - `bios_unchanged_after_restart`: the update staged but did not apply.
 * - `bios_unchanged_needs_display`: as above, on a model whose firmware skips a staged
 *   BIOS update when no display is attached (Dell OptiPlex 3060, 5060, 7060).
 */
export const OEM_BIOS_UNCHANGED_ERROR_CODES = ['bios_unchanged_after_restart', 'bios_unchanged_needs_display'] as const;
export type OemBiosUnchangedErrorCode = (typeof OEM_BIOS_UNCHANGED_ERROR_CODES)[number];

export function isOemBiosUnchangedErrorCode(code: string | null | undefined): code is OemBiosUnchangedErrorCode {
  return typeof code === 'string' && (OEM_BIOS_UNCHANGED_ERROR_CODES as readonly string[]).includes(code);
}

/**
 * Why the dispatch seam refused a run. Shared so the console's copy for each one is
 * checked against this list. All of them are 409s except `device_not_found` (404) and
 * `trust_denied` (403).
 */
export const OEM_DISPATCH_REFUSALS = [
  'flag_off',
  'lane_closed',
  'kill_switch',
  'agent_too_old',
  'not_applicable',
  'not_supported',
  'ephemeral',
  'parked',
  /** The device's organization or partner is not active. */
  'tenant_inactive',
  'offline',
  'run_in_flight',
  'no_open_categories',
  /** Unknown id, or a device no longer in the expected org. */
  'device_not_found',
  'decommissioned',
  'trust_denied',
  /** Queued, then terminalised by the socket push's own claim-time eligibility. */
  'cancelled_at_claim',
] as const;
export type OemDispatchRefusal = (typeof OEM_DISPATCH_REFUSALS)[number];

/**
 * Lanes `oem_observe` can read (observe-first amendment, #11065). Dell has no stage entry: its
 * lab wave stands, so there is nothing to observe there.
 */
export const OEM_OBSERVE_LANES = ['surface', 'hp', 'lenovo'] as const;
export type OemObserveLane = (typeof OEM_OBSERVE_LANES)[number];

/**
 * First agent release that ships the read-only `oem_observe` handler. Its own minimum, so an older
 * agent never receives the type (it would only reject it as unknown). Set to the release after the
 * one in rc when the contract was added; move it if that release slips.
 */
export const OEM_OBSERVE_MIN_AGENT_VERSION = '0.131.0';

/** Whether an agent can run `oem_observe`. Fails CLOSED, like `agentSupportsOemUpdates`. */
export function agentSupportsOemObserve(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), OEM_OBSERVE_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

/**
 * Why the observe seam refused. Its own list rather than more members of
 * `OEM_DISPATCH_REFUSALS`, whose console copy is user-facing: observe is an internal canary
 * instrument, and only our own operators reach it.
 */
export const OEM_OBSERVE_REFUSALS = [
  'device_not_found',
  'flag_off',
  'not_canary',
  'ephemeral',
  'parked',
  'tenant_inactive',
  'decommissioned',
  'not_applicable',
  'kill_switch',
  'agent_too_old',
  'no_policy',
  'offline',
  'recent_observation',
  'trust_denied',
  'cancelled_at_claim',
] as const;
export type OemObserveRefusal = (typeof OEM_OBSERVE_REFUSALS)[number];
