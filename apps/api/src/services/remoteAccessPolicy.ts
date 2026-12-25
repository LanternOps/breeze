/**
 * Remote Access Policy Enforcement
 *
 * Resolves the effective `remote_access` configuration policy for a device
 * and provides granular capability checks. Used by remote session, tunnel,
 * system tool, and WebSocket routes to block access when policy disables it.
 *
 * When no policy is assigned, all capabilities default to enabled (permissive) —
 * except, on hosted, the clipboard and the sound from the device to the viewer;
 * see policyBaselineDefaults.ts.
 */

import { resolveEffectiveConfig, type EffectiveConfiguration } from './configurationPolicy';
import { reportInvalidStoredSettings, type InvalidStoredSettingsReport } from './invalidStoredSettingsReport';
import { remoteAccessInlineSettingsSchema, withReadableStoredAudioFlag } from '@breeze/shared/validators';
import type { AuthContext } from '../middleware/auth';
import { getRemoteAccessBaseline } from './policyBaselineDefaults';
import { db, withDbTransaction } from '../db';
import { registerClusterInvalidator } from './clusterInvalidator';
import { isParkedDevice, PARKED_DEVICE_COMMAND_REFUSAL_CODE } from './unassignedPool/deliveryEligibility';
import {
  MOST_RESTRICTIVE_REMOTE_ACCESS_SETTINGS,
  stricterRemoteAccessSettings,
} from './remoteAccessRestriction';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RemoteAccessSettings {
  webrtcDesktop: boolean;
  vncRelay: boolean;
  remoteTools: boolean;
  // Clipboard sync over the WebRTC desktop channel, gated per direction and
  // enforced agent-side (the viewer is untrusted, so the agent must not open
  // the channel / run the watcher when disabled). Finding #7.
  //   clipboardHostToViewer = remote machine's clipboard streamed to the
  //     operator's viewer — the silent-exfiltration vector (passwords / MFA
  //     codes / secrets the end user copies leak within ~500ms).
  //   clipboardViewerToHost = operator pasting into the remote machine
  //     (operator-initiated, lower risk).
  clipboardHostToViewer: boolean;
  clipboardViewerToHost: boolean;
  // Whether the technician may switch on the sound of the remote machine in a
  // WebRTC desktop session. Enforced agent-side, like the clipboard.
  audioHostToViewer: boolean;
  enableProxy: boolean;
  defaultAllowedPorts: number[];
  autoEnableProxy: boolean;
  maxConcurrentTunnels: number;
  idleTimeoutMinutes: number;
  maxSessionDurationHours: number;
}

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
  /**
   * Machine-readable refusal; set only for a device parked in a holding org.
   * The same code the command-delivery refusal carries; routes pass it through.
   */
  code?: typeof PARKED_DEVICE_COMMAND_REFUSAL_CODE;
  policyName?: string;
  policyId?: string;
}

export type RemoteCapability = 'webrtcDesktop' | 'vncRelay' | 'remoteTools' | 'proxy';

// Applied defaults for an unassigned device — including the isHosted-dependent
// clipboard direction (Finding #7) and sound — live in policyBaselineDefaults.ts
// (single source of truth, #1725).
const DEFAULTS: RemoteAccessSettings = getRemoteAccessBaseline();

const PARKED_DEVICE_REMOTE_REFUSAL =
  'This device is waiting to be assigned to an organization; remote access is unavailable until then';

const CAPABILITY_LABELS: Record<RemoteCapability, string> = {
  webrtcDesktop: 'Remote desktop',
  vncRelay: 'VNC relay',
  remoteTools: 'Remote tools',
  proxy: 'Network proxy',
};

// Defensive clamps for the agent-enforced session-lifetime fields. Even after
// Zod validation these are clamped again here so a future schema relaxation (or
// a DEFAULTS edit) can never push the agent into never-idle-out / never-expire
// territory. 0 is still a legitimate "disabled" sentinel for the idle timeout.
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** Policy floor and ceiling for the session hard cap. */
export const MIN_MAX_SESSION_DURATION_HOURS = 1;
export const MAX_MAX_SESSION_DURATION_HOURS = 12;

// One reconciliation warning per policy per process. Stored policies written
// before the 12 h cap can hold `0` ("unlimited") or anything up to 168; those
// are clamped here rather than rejected, because rejecting them at the shared
// Zod schema would discard the WHOLE settings blob and fall back to DEFAULTS —
// re-enabling clipboard and every other gate the policy meant to close.
//
// The key is the POLICY id, never the device: an out-of-range value is a
// property of the policy, and one bad policy assigned to a 5,000-device fleet
// would otherwise emit 5,000 identical warnings. Resolves with no source policy
// (`resolveDesktopSessionPolicy`, which re-clamps already-clamped settings, and
// the DEFAULTS baseline) share one fixed sentinel key so that case is reported
// at most once per process rather than once per device.
const NO_POLICY_WARN_KEY = '(no source policy)';
const clampWarned = new Set<string>();

function warnClampOnce(key: string, message: string): void {
  if (clampWarned.has(key)) return;
  clampWarned.add(key);
  console.warn(message);
}

export function resetRemoteAccessClampWarningsForTests(): void {
  clampWarned.clear();
}

/**
 * `maxSessionDurationHours` is clamped to [1, 12]:
 *   - `0` no longer means "unlimited" — it resolves to the 12 h hard cap;
 *   - anything above 12 clamps down to 12.
 * Policy can SHORTEN the desktop session cap, never extend it.
 */
export function clampSettings(
  settings: RemoteAccessSettings,
  context?: { policyId?: string | null; deviceId?: string },
): RemoteAccessSettings {
  const requested = settings.maxSessionDurationHours;
  const maxSessionDurationHours = Number.isFinite(requested) && Math.trunc(requested) > 0
    ? clamp(requested, MIN_MAX_SESSION_DURATION_HOURS, MAX_MAX_SESSION_DURATION_HOURS)
    : MAX_MAX_SESSION_DURATION_HOURS;

  if (maxSessionDurationHours !== Math.trunc(requested)) {
    warnClampOnce(
      context?.policyId ?? NO_POLICY_WARN_KEY,
      `[RemoteAccessPolicy] maxSessionDurationHours=${requested} on policy ` +
        `${context?.policyId ?? '(none)'} is outside the supported range ` +
        `[${MIN_MAX_SESSION_DURATION_HOURS}, ${MAX_MAX_SESSION_DURATION_HOURS}] ` +
        `(0/"unlimited" is no longer supported); resolving to ${maxSessionDurationHours} hours. ` +
        'Update the remote-access policy to a value in range.',
    );
  }

  return {
    ...settings,
    idleTimeoutMinutes: clamp(settings.idleTimeoutMinutes, 0, 1440),
    maxSessionDurationHours,
  };
}

// ---------------------------------------------------------------------------
// Cache — in-memory, max age chosen per caller
// ---------------------------------------------------------------------------

/**
 * A `remote_access` row that may only restrict the device (it comes from a
 * device group keyed on fields the device reports about itself). `settings`
 * are that row's own; the resolved settings are already the stricter of it
 * and the winner. Kept so a refusal can name the policy that caused it.
 */
export interface RemoteAccessRestriction {
  settings: RemoteAccessSettings;
  policyName: string | null;
  policyId: string | null;
  /**
   * True when the restricting row's stored settings could not be read, so
   * `settings` are the most restrictive ones (every remote capability off).
   */
  unreadable: boolean;
}

/** What the audit entry for an unreadable restriction says the resolver used instead. */
export const UNREADABLE_REMOTE_ACCESS_RESTRICTION_FALLBACK = 'every remote capability turned off';

interface CacheEntry {
  settings: RemoteAccessSettings;
  policyName: string | null;
  policyId: string | null;
  restriction: RemoteAccessRestriction | null;
  resolvedAt: number;
}

const cache = new Map<string, CacheEntry>();

/**
 * Default max age (30 s). Capability checks (`checkRemoteAccess`) and the
 * desktop-session policy use it: a policy that switches a capability OFF must
 * bite quickly.
 */
const DEFAULT_CACHE_MAX_AGE_MS = 30_000;

/**
 * #8053 — the heartbeat's max age. The heartbeat reads only `vncRelay` (whether
 * the agent manages the remote-management tunnel), on a 60 s beat, so the 30 s
 * default could never hit and every beat re-ran the full effective-config
 * resolution inside the org transaction. Three minutes lets two beats in three
 * reuse it. The policy CRUD, assignment and remote_access feature-link routes
 * call `invalidateRemoteAccessCache()`, so on every API instance (W05 cluster
 * cache bus, #8636) those changes land on the next beat. Everything else that
 * can change a device's effective policy (device-group membership, a device
 * moving site/org, and other instances while Redis is down) is bounded by this
 * max age instead. Never pass it from a capability gate.
 */
export const HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS = 180_000;

// Entries are kept for the longest max age any caller may ask for.
const CACHE_RETENTION_MS = Math.max(DEFAULT_CACHE_MAX_AGE_MS, HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS);

// Sweep stale entries every 60 s
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.resolvedAt >= CACHE_RETENTION_MS) cache.delete(key);
  }
}, 60_000).unref();

// Bumped on every invalidation. A resolution that started before a bump still
// answers its own caller but is not stored, so a read that saw pre-change rows
// cannot repopulate the cache after the change invalidated it.
let cacheGeneration = 0;

function dropCached(deviceId?: string): void {
  cacheGeneration += 1;
  if (deviceId) {
    cache.delete(deviceId);
  } else {
    cache.clear();
  }
}

const remoteAccessInvalidator = registerClusterInvalidator('device-remote-access-policy', dropCached);

/**
 * Drop cached resolutions now AND again once the caller's DB transaction has
 * settled. Policy routes call this from inside their request transaction,
 * before COMMIT; without the second drop, a heartbeat resolving in that window
 * would re-cache the pre-change policy for the heartbeat's whole max age.
 * After COMMIT the drop is also announced to every other API instance (#8636).
 */
export function invalidateRemoteAccessCache(deviceId?: string): void {
  remoteAccessInvalidator.invalidateAroundCommit(deviceId);
}

// ---------------------------------------------------------------------------
// System-scoped auth (no org filter) for internal resolution
// ---------------------------------------------------------------------------

const systemAuth: AuthContext = {
  principal: { kind: 'system', reason: 'remote-access-policy-resolution' },
  user: { id: 'system', email: 'system', name: 'System', isPlatformAdmin: false },
  token: {} as any,
  partnerId: null,
  orgId: null,
  scope: 'system',
  accessibleOrgIds: null,
  orgCondition: () => undefined,
  canAccessOrg: () => true,
};

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

interface ResolvedRemoteAccess {
  settings: RemoteAccessSettings;
  policyName: string | null;
  policyId: string | null;
  /**
   * #8616: true when an effective config was found for the device (including
   * "no remote_access policy applies", a real decision). False when it was not
   * (e.g. the device is not visible), in which case `settings` are the
   * defaults, not a decision; the heartbeat then retains the agent's state for
   * a protocol-aware agent. Additive: existing callers keep reading `settings`.
   */
  resolved: boolean;
  /** Set when a restrict-only row narrowed `settings`; see RemoteAccessRestriction. */
  restriction: RemoteAccessRestriction | null;
}

export async function resolveRemoteAccessForDevice(
  deviceId: string,
  options: { bypassCache?: boolean; maxAgeMs?: number; savepoint?: boolean } = {},
): Promise<ResolvedRemoteAccess> {
  // Check cache
  const now = Date.now();
  const maxAgeMs = Math.min(options.maxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS, CACHE_RETENTION_MS);
  const cached = options.bypassCache ? undefined : cache.get(deviceId);
  if (cached && now - cached.resolvedAt < maxAgeMs) {
    // Only resolutions that found an effective config are cached (below).
    return {
      settings: cached.settings,
      policyName: cached.policyName,
      policyId: cached.policyId,
      restriction: cached.restriction,
      resolved: true,
    };
  }

  // Resolve via the generic config policy engine
  const generationAtStart = cacheGeneration;
  // #8997: `savepoint` (caller must be inside a DB context) confines a failed
  // read to a savepoint so a caller that catches the error does not leave the
  // surrounding transaction aborted. Only the cache-miss path pays for it.
  const effective = options.savepoint
    ? await withDbTransaction(() => resolveEffectiveConfig(deviceId, systemAuth))
    : await resolveEffectiveConfig(deviceId, systemAuth);

  const { settings, policyName, policyId, restriction, unreadableRestrictionReport } = remoteAccessFromEffective(effective, deviceId);
  // Recorded once per link per hour (the report dedupes), as for containment.
  if (unreadableRestrictionReport) reportInvalidStoredSettings(unreadableRestrictionReport);

  // Only cache successful resolutions (don't cache when device not found), and
  // only when no invalidation landed while this one was in flight.
  if (effective && generationAtStart === cacheGeneration) {
    cache.set(deviceId, { settings, policyName, policyId, restriction, resolvedAt: now });
  }

  return { settings, policyName, policyId, restriction, resolved: effective != null };
}

/**
 * The remote-access settings a device gets from one resolved effective
 * configuration: the winning row (or the baseline when none), narrowed by a
 * restrict-only row when there is one. Shared by enforcement and by the views
 * that show an administrator what the device gets, so the two cannot differ.
 * A synthesized defaults layer (`sourceLevel: 'default'`) counts as no winner.
 */
export function remoteAccessFromEffective(
  effective: Pick<EffectiveConfiguration, 'features' | 'restrictOnlyFeatures'> | null,
  deviceId: string,
): {
  settings: RemoteAccessSettings;
  policyName: string | null;
  policyId: string | null;
  restriction: RemoteAccessRestriction | null;
  /** Set when the restriction could not be read and can be recorded (its link and the device's org are known). */
  unreadableRestrictionReport: InvalidStoredSettingsReport | null;
} {
  let settings = { ...DEFAULTS };
  let policyName: string | null = null;
  let policyId: string | null = null;
  let restriction: RemoteAccessRestriction | null = null;
  let unreadableRestrictionReport: InvalidStoredSettingsReport | null = null;

  const winner = effective?.features?.remote_access;
  if (winner && winner.sourceLevel !== 'default') {
    settings = settingsFromFeature(winner, deviceId).settings;
    policyName = winner.sourcePolicyName ?? null;
    policyId = winner.sourcePolicyId ?? null;
  }

  // A remote_access row from a device group keyed on fields the device reports
  // about itself may only restrict: the device gets the stricter of it and
  // what it resolved to above (the winner, or the baseline).
  const restrictOnly = effective?.restrictOnlyFeatures?.remote_access;
  if (restrictOnly) {
    // An unreadable restriction narrows everything (never the open baseline).
    const read = settingsFromFeature(restrictOnly, deviceId, {
      ...MOST_RESTRICTIVE_REMOTE_ACCESS_SETTINGS,
      defaultAllowedPorts: [],
    });
    restriction = {
      settings: read.settings,
      policyName: restrictOnly.sourcePolicyName ?? null,
      policyId: restrictOnly.sourcePolicyId ?? null,
      unreadable: read.issues !== null,
    };
    if (read.issues !== null && restrictOnly.featureLinkId && restrictOnly.deviceOrgId) {
      unreadableRestrictionReport = {
        feature: 'remote_access',
        orgId: restrictOnly.deviceOrgId,
        deviceId,
        featureLinkId: restrictOnly.featureLinkId,
        sourcePolicyId: restrictOnly.sourcePolicyId ?? null,
        issues: read.issues,
        fallback: UNREADABLE_REMOTE_ACCESS_RESTRICTION_FALLBACK,
      };
    }
    settings = stricterRemoteAccessSettings(settings, restriction.settings);
  }

  return { settings, policyName, policyId, restriction, unreadableRestrictionReport };
}

/**
 * Validated, clamped settings of one resolved `remote_access` row, over the
 * defaults. The inlineSettings blob is untyped JSONB — validate it through Zod
 * before it can flow to the agent. A bad value (non-boolean clipboard flag, a
 * zero/negative/huge maxSessionDurationHours) would otherwise be trusted
 * verbatim. On parse failure return `onInvalid` (DEFAULTS for the winning row;
 * the most restrictive settings for a restriction) rather than shipping
 * garbage, with the schema issue paths. Numeric lifetime fields are
 * additionally clamped.
 */
function settingsFromFeature(
  feature: { inlineSettings?: unknown; sourcePolicyId?: string | null },
  deviceId: string,
  onInvalid: RemoteAccessSettings = { ...DEFAULTS },
): { settings: RemoteAccessSettings; issues: string[] | null } {
  const parsed = remoteAccessInlineSettingsSchema.safeParse(withReadableStoredAudioFlag(feature.inlineSettings ?? {}));
  if (parsed.success) {
    return {
      settings: clampSettings(
        { ...DEFAULTS, ...parsed.data },
        { policyId: feature.sourcePolicyId ?? null, deviceId },
      ),
      issues: null,
    };
  }
  console.warn(
    `[RemoteAccessPolicy] Invalid remote_access inlineSettings on policy ${feature.sourcePolicyId ?? '(none)'} for device ${deviceId}; using the fallback settings:`,
    parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
  );
  // Paths only for the audit entry: messages can echo rejected values.
  return { settings: onInvalid, issues: parsed.error.issues.map((i) => i.path.join('.') || '(root)') };
}

// ---------------------------------------------------------------------------
// Granular capability checks
// ---------------------------------------------------------------------------

export async function checkRemoteAccess(
  deviceId: string,
  capability: RemoteCapability,
  options: { bypassCache?: boolean } = {},
): Promise<PolicyCheckResult> {
  let settings: RemoteAccessSettings;
  let policyName: string | null = null;
  let policyId: string | null = null;
  let restriction: RemoteAccessRestriction | null = null;

  try {
    // A device parked in its partner's holding org gets no remote capability,
    // whatever the policy (none assigned means everything enabled). Asked on
    // every call, never cached: a parked device can be assigned out of the
    // holding org, and the answer must follow it immediately.
    if (await isParkedDevice(db, deviceId)) {
      return {
        allowed: false,
        code: PARKED_DEVICE_COMMAND_REFUSAL_CODE,
        reason: PARKED_DEVICE_REMOTE_REFUSAL,
      };
    }
    const resolved = await resolveRemoteAccessForDevice(deviceId, options);
    settings = resolved.settings;
    policyName = resolved.policyName;
    policyId = resolved.policyId;
    restriction = resolved.restriction;
  } catch (err) {
    // Fail-closed: deny access when policy resolution fails
    console.error(
      `[RemoteAccessPolicy] Failed to resolve policy for device ${deviceId}, capability=${capability}:`,
      err instanceof Error ? err.message : err
    );
    return {
      allowed: false,
      reason: 'Unable to verify remote access policy. Please try again or contact your administrator.',
    };
  }

  const settingsKey = capability === 'proxy' ? 'enableProxy' : capability;
  const allowed = settings[settingsKey] === true;

  if (allowed) {
    return { allowed: true };
  }

  // Name the policy that actually turned the capability off: the restriction
  // when it did, otherwise the winner.
  if (restriction && restriction.settings[settingsKey] !== true) {
    policyName = restriction.policyName;
    policyId = restriction.policyId;
  }

  const label = CAPABILITY_LABELS[capability];
  const policyRef = policyName ? ` by policy "${policyName}"` : ' by configuration policy';
  return {
    allowed: false,
    reason: `${label} is disabled${policyRef}`,
    policyName: policyName ?? undefined,
    policyId: policyId ?? undefined,
  };
}

/**
 * Resolve the agent-enforced desktop session policy fields that ride along in
 * the `start_desktop` payload. Centralizes the mapping so both offer handlers
 * (JWT path in remote/sessions.ts and viewer-token path in desktopWs.ts) push
 * the agent the same clipboard + session-lifetime policy. The agent enforces
 * these because the viewer is untrusted. Findings #2 and #7.
 */
export interface DesktopSessionPolicy {
  clipboard: { hostToViewer: boolean; viewerToHost: boolean };
  /** The agent treats a missing or malformed value as not allowed. */
  audio: { hostToViewer: boolean };
  idleTimeoutMinutes: number;
  maxSessionDurationHours: number;
}

// Safe-but-restrictive policy shipped to the agent when policy resolution
// fails. Clipboard is OFF in both directions (no silent exfil, no paste), sound
// from the device is OFF, and
// the session gets a 5-minute idle timeout (deliberately shorter than the
// 30-minute baseline in policyBaselineDefaults.ts) + the default max duration so a
// resolution outage can't leave a long-lived, fully-permissive session. The
// capability gate itself is already enforced fail-closed by `checkRemoteAccess`
// (which the offer handlers call first), so this only governs the in-session
// clipboard/sound/lifetime knobs.
const FAILSAFE_DESKTOP_POLICY: DesktopSessionPolicy = {
  clipboard: { hostToViewer: false, viewerToHost: false },
  audio: { hostToViewer: false },
  idleTimeoutMinutes: 5,
  maxSessionDurationHours: 8,
};

export async function resolveDesktopSessionPolicy(deviceId: string): Promise<DesktopSessionPolicy> {
  // Fail-closed: `resolveRemoteAccessForDevice` can throw (e.g. config-engine
  // DB error). The offer handlers `await` this without their own guard, so an
  // unhandled throw here would 500 the request. Degrade to a restrictive policy
  // instead and let the request proceed (the capability check already gated it).
  let settings: RemoteAccessSettings;
  try {
    ({ settings } = await resolveRemoteAccessForDevice(deviceId));
  } catch (err) {
    console.error(
      `[RemoteAccessPolicy] Failed to resolve desktop session policy for device ${deviceId}; using failsafe restrictive policy:`,
      err instanceof Error ? err.message : err
    );
    return FAILSAFE_DESKTOP_POLICY;
  }

  const clamped = clampSettings(settings, { deviceId });
  return {
    clipboard: {
      hostToViewer: clamped.clipboardHostToViewer,
      viewerToHost: clamped.clipboardViewerToHost,
    },
    audio: { hostToViewer: clamped.audioHostToViewer },
    idleTimeoutMinutes: clamped.idleTimeoutMinutes,
    maxSessionDurationHours: clamped.maxSessionDurationHours,
  };
}
