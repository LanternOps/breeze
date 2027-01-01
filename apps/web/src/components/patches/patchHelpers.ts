import type { Patch, PatchSeverity, PatchApprovalStatus, PatchInstallFailure } from './PatchList';
import type { RingFeatureUpdates, UpdateRingItem } from './UpdateRingList';

const DEFAULT_RING_FEATURE_UPDATES: RingFeatureUpdates = { mode: 'block' };

const severityMap: Record<string, PatchSeverity> = {
  critical: 'critical',
  high: 'important',
  important: 'important',
  medium: 'moderate',
  moderate: 'moderate',
  low: 'low',
  info: 'low'
};

const approvalMap: Record<string, PatchApprovalStatus> = {
  approved: 'approved',
  approve: 'approved',
  declined: 'declined',
  decline: 'declined',
  rejected: 'declined',
  reject: 'declined',
  deferred: 'deferred',
  defer: 'deferred',
  pending: 'pending'
};

const osLabels: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  // The API's inferPatchOs returns the literal 'unknown' when it can't
  // resolve an OS — render it with the same casing as the no-value label.
  unknown: 'Unknown'
};

function formatSourceLabel(value: unknown): string {
  if (typeof value !== 'string') {
    return value ? String(value) : 'Unknown';
  }
  if (!value.trim()) return 'Unknown';
  return value
    .replace(/_/g, ' ')
    .split(' ')
    .map(part => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(' ');
}

function normalizeSeverity(value?: string): PatchSeverity {
  if (!value) return 'unrated';
  const normalized = value.toLowerCase();
  if (normalized === 'unknown') return 'unrated';
  return severityMap[normalized] ?? 'unrated';
}

/**
 * #9387: provenance of a device-reported severity. Only a real rating has
 * one — an unrated patch is never shown as "derived".
 */
function normalizeSeveritySource(value: unknown, severity: PatchSeverity): Patch['severitySource'] {
  if (severity === 'unrated') return undefined;
  return value === 'derived' || value === 'vendor' ? value : undefined;
}

function normalizeApprovalStatus(value?: string): PatchApprovalStatus {
  if (!value) return 'pending';
  return approvalMap[value.toLowerCase()] ?? 'pending';
}

function normalizeOs(value?: string): string {
  if (!value) return 'Unknown';
  return osLabels[value.toLowerCase()] ?? value;
}

export function normalizePatch(raw: Record<string, unknown>, index: number): Patch {
  const id = raw.id ?? raw.patchId ?? raw.patch_id ?? `patch-${index}`;
  const title = raw.title ?? raw.name ?? raw.patchTitle ?? 'Untitled patch';
  const source = raw.source ?? raw.sourceName ?? raw.source_label;
  // Prefer a scalar os field; fall back to the first entry of an osTypes
  // array (the raw patch-catalog shape) so endpoints that omit the derived
  // scalar don't render every row as "Unknown" (#2215).
  const osTypesRaw = raw.osTypes ?? raw.os_types;
  const os = raw.os ?? raw.osType ?? raw.os_type ?? raw.platform
    ?? (Array.isArray(osTypesRaw) && osTypesRaw.length > 0 ? osTypesRaw[0] : undefined);
  // No createdAt fallback: that is when the catalog imported the patch, not
  // when the vendor released it. Linux package managers (apt/dnf/yum) never
  // supply a release date, so the
  // fallback showed import dates as release dates (#7800). Empty renders as
  // "Unknown" in PatchList.
  const releaseDate = raw.releaseDate ?? raw.releasedAt ?? raw.release_date ?? '';
  const approvalStatus = raw.approvalStatus ?? raw.approval_status ?? raw.status;
  const vendor = raw.vendor ?? null;
  const cveIdsRaw = raw.cveIds ?? raw.cve_ids;
  const cveIds = Array.isArray(cveIdsRaw)
    ? cveIdsRaw.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : undefined;

  const severity = normalizeSeverity(raw.severity ? String(raw.severity) : undefined);

  return {
    id: String(id),
    title: String(title),
    severity,
    severitySource: normalizeSeveritySource(raw.severitySource ?? raw.severity_source, severity),
    source: typeof source === 'string' && source.trim() ? source : 'unknown',
    os: normalizeOs(os ? String(os) : undefined),
    releaseDate: String(releaseDate),
    approvalStatus: normalizeApprovalStatus(approvalStatus ? String(approvalStatus) : undefined),
    description: raw.description ? String(raw.description) : undefined,
    vendor: typeof vendor === 'string' && vendor.trim() ? vendor : null,
    cveIds,
    packageId: typeof raw.packageId === 'string' && raw.packageId.trim() ? raw.packageId : null,
    firstSeenAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : undefined,
    category: typeof raw.category === 'string' && raw.category.trim() ? raw.category : null,
    installFailure: readInstallFailure(raw.installFailure),
    deferUntil: typeof raw.deferUntil === 'string' && raw.deferUntil ? raw.deferUntil : null,
    approvedByRing: raw.approvedByRing === true,
    // #8728: devices in the caller's scope that still need the patch.
    outstandingDeviceCount: typeof raw.outstandingDeviceCount === 'number' ? raw.outstandingDeviceCount : undefined,
    externalId: typeof raw.externalId === 'string' && raw.externalId.trim() ? raw.externalId : undefined,
    version: typeof raw.version === 'string' && raw.version.trim() ? raw.version : null,
  };
}

/**
 * #4223 deployment overlay. Returns undefined for null/absent (no failed
 * attempt) or a shape we don't recognise, so a malformed payload renders as
 * the plain approval badge rather than a broken failure badge.
 */
export function readInstallFailure(value: unknown): PatchInstallFailure | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.deviceCount !== 'number' || typeof v.failedAt !== 'string') return undefined;
  return {
    deviceCount: v.deviceCount,
    error: typeof v.error === 'string' ? v.error : null,
    failedAt: v.failedAt,
  };
}

const RING_SEVERITIES = ['critical', 'important', 'moderate', 'low'] as const;
type RingSeverity = (typeof RING_SEVERITIES)[number];

const DISABLED_RING_AUTO_APPROVE: NonNullable<UpdateRingItem['autoApprove']> = {
  enabled: false, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null,
  autoApproveUnrated: false,
};

/**
 * Normalize a ring's stored `autoApprove` JSONB (#1317) into the typed form
 * the editor expects. Tolerant of every historical shape the API may have
 * stored: `{}` / missing → disabled; boolean `true` → enabled with no severity
 * filter; the typed `{ enabled, severities, deferralDays, thirdPartyApps,
 * thirdPartyDeferralDays }` object passes through. Mirrors the API-side
 * `parseRingAutoApprove`, including:
 *  - the legacy-compat rule for the third-party gate: an absent
 *    `thirdPartyApps` key derives from whether any severity is selected
 *    (pre-gate rings auto-approved third-party updates whenever the ring
 *    auto-approved anything);
 *  - fail-closed holds: a PRESENT but invalid `deferralDays` or
 *    `thirdPartyDeferralDays` means the evaluator treats the row as disabled,
 *    so the editor must show it disabled too — coercing to a valid-looking
 *    value here would let a save silently resurrect config the evaluator
 *    fail-closed on. Absent/null `thirdPartyDeferralDays` = inherit (null).
 *
 * One deliberate editor-vs-evaluator divergence: a well-formed but DISABLED
 * row keeps its stored severities/fields here (the evaluator collapses any
 * disabled row, but the editor must not lose a selection the operator parked
 * behind the off switch).
 *
 * Dropping a field here is a silent policy loss: the editor round-trips this
 * object straight back into the PATCH body, so anything not carried is written
 * back as its default.
 */
function normalizeRingAutoApprove(raw: unknown): UpdateRingItem['autoApprove'] {
  if (raw === true) {
    return { enabled: true, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null, autoApproveUnrated: false };
  }
  if (!raw || typeof raw !== 'object') {
    return { ...DISABLED_RING_AUTO_APPROVE };
  }
  const obj = raw as Record<string, unknown>;
  const severities = Array.isArray(obj.severities)
    ? obj.severities.filter((s): s is RingSeverity => RING_SEVERITIES.includes(s as RingSeverity))
    : [];
  let deferralDays = 0;
  if (obj.deferralDays !== undefined) {
    const rawHold = obj.deferralDays;
    if (typeof rawHold !== 'number' || !Number.isInteger(rawHold) || rawHold < 0) {
      return { ...DISABLED_RING_AUTO_APPROVE };
    }
    deferralDays = rawHold;
  }
  const thirdPartyApps =
    'thirdPartyApps' in obj ? obj.thirdPartyApps === true : severities.length > 0;
  let thirdPartyDeferralDays: number | null = null;
  const rawThirdPartyHold = obj.thirdPartyDeferralDays;
  if (rawThirdPartyHold !== undefined && rawThirdPartyHold !== null) {
    if (
      typeof rawThirdPartyHold !== 'number'
      || !Number.isInteger(rawThirdPartyHold)
      || rawThirdPartyHold < 0
      || rawThirdPartyHold > 365
    ) {
      return { ...DISABLED_RING_AUTO_APPROVE };
    }
    thirdPartyDeferralDays = rawThirdPartyHold;
  }
  const autoApproveUnrated = obj.autoApproveUnrated === true;

  return { enabled: obj.enabled === true, severities, deferralDays, thirdPartyApps, thirdPartyDeferralDays, autoApproveUnrated };
}

/**
 * Read the ring's stored feature-update policy. Anything that is not one of
 * the three shapes (older API, malformed row) loads as block, which is also
 * what the server treats it as.
 */
export function normalizeRingFeatureUpdates(raw: unknown): RingFeatureUpdates {
  if (!raw || typeof raw !== 'object') return DEFAULT_RING_FEATURE_UPDATES;
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'allow') return { mode: 'allow' };
  if (
    obj.mode === 'pin'
    && (obj.product === 'windows-11' || obj.product === 'windows-10')
    && typeof obj.targetVersion === 'string' && obj.targetVersion.length > 0
  ) {
    return { mode: 'pin', product: obj.product, targetVersion: obj.targetVersion.toUpperCase() };
  }
  return DEFAULT_RING_FEATURE_UPDATES;
}

export function normalizeRing(raw: Record<string, unknown>): UpdateRingItem {
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? 'Untitled'),
    description: raw.description ? String(raw.description) : null,
    enabled: raw.enabled !== false,
    ringOrder: Number(raw.ringOrder ?? 0),
    deferralDays: Number(raw.deferralDays ?? 0),
    deadlineDays: raw.deadlineDays != null ? Number(raw.deadlineDays) : null,
    gracePeriodHours: Number(raw.gracePeriodHours ?? 4),
    autoApprove: normalizeRingAutoApprove(raw.autoApprove),
    categoryRules: Array.isArray(raw.categoryRules) ? raw.categoryRules as UpdateRingItem['categoryRules'] : [],
    // #8187: the ring's per-app block / pin rules. The editor round-trips this
    // value, so anything that is not a list (missing on an older API, or a
    // malformed row) loads as no rules rather than reaching the form.
    appRules: Array.isArray(raw.appRules) ? raw.appRules as UpdateRingItem['appRules'] : [],
    featureUpdates: normalizeRingFeatureUpdates(raw.featureUpdates),
    // #14129: both switches default on, so only an explicit false reads as off.
    holdFailingVersions: raw.holdFailingVersions !== false,
    restorePreviousOnMissing: raw.restorePreviousOnMissing !== false,
    deviceCount: raw.deviceCount != null ? Number(raw.deviceCount) : undefined,
    usedByPolicy: typeof raw.usedByPolicy === 'boolean' ? raw.usedByPolicy : undefined,
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
  };
}

export function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
