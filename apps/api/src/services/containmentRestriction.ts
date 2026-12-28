/**
 * "The stricter of two" for containment settings.
 *
 * Used where a `containment` row may only RESTRICT a device: a row from a
 * device group keyed on fields the device reports about itself (see
 * `SELF_REPORTED_GROUP_RESTRICT_ONLY_FEATURE_TYPES`). Isolation is the
 * protective state, so "stricter" means the device stays more isolated: fewer
 * extra permits while isolated, the relay only when both allow it, and a
 * signed release token when either asks for one, and the dead-man window
 * off when either turns it off, otherwise the longer window. The dead-man
 * window releases isolation when the agent loses the server, so a longer one
 * (or none) keeps the device isolated longer. It cannot strand a device: the
 * isolation still ends at its expiry, the management channel is always
 * permitted, and a release code or signed token still works offline.
 *
 * `defaultTtlHours` keeps the base's value: no path reads it from the policy
 * (an isolation's length comes from the start request).
 *
 * Pure functions; both inputs are complete, already-validated settings.
 */
import {
  CONTAINMENT_POLICY_DEFAULTS,
  containmentInlineSettingsSchema,
  type ContainmentInlineSettings,
} from '@breeze/shared';

type Permit = ContainmentInlineSettings['extraAllow'][number];

function destinationOf(entry: Permit): string {
  return 'host' in entry ? `host:${entry.host.toLowerCase()}` : `cidr:${entry.cidr.toLowerCase()}`;
}

/** Ports `restriction` allows to one destination for one protocol. */
function allowedPorts(restriction: readonly Permit[], destination: string, proto: 'tcp' | 'udp'): Set<number> {
  const ports = new Set<number>();
  for (const entry of restriction) {
    if (destinationOf(entry) !== destination) continue;
    if (entry.proto !== proto && entry.proto !== 'udp+tcp') continue;
    for (const port of entry.ports) ports.add(port);
  }
  return ports;
}

/**
 * Permits both sides allow: each base permit keeps only the ports the
 * restriction also allows to the same destination and protocol (a `udp+tcp`
 * permit only the ports allowed for both). Destinations match exactly (a host
 * case-insensitively, a network by the same CIDR), never by overlap, so the
 * result can only be narrower than either side. Base labels are kept.
 */
function intersectPermits(base: readonly Permit[], restriction: readonly Permit[]): Permit[] {
  const kept: Permit[] = [];
  for (const entry of base) {
    const destination = destinationOf(entry);
    const tcp = allowedPorts(restriction, destination, 'tcp');
    const udp = allowedPorts(restriction, destination, 'udp');
    const ports = entry.ports.filter((port) =>
      entry.proto === 'tcp' ? tcp.has(port)
        : entry.proto === 'udp' ? udp.has(port)
          : tcp.has(port) && udp.has(port));
    if (ports.length > 0) kept.push({ ...entry, ports });
  }
  return kept;
}

/** Off (0) when either side is off, otherwise the longer window. */
function stricterDeadManMinutes(base: number, restriction: number): number {
  if (base === 0 || restriction === 0) return 0;
  return Math.max(base, restriction);
}

export function stricterContainmentSettings(
  base: ContainmentInlineSettings,
  restriction: ContainmentInlineSettings,
): ContainmentInlineSettings {
  return {
    version: 1,
    extraAllow: intersectPermits(base.extraAllow, restriction.extraAllow),
    defaultTtlHours: base.defaultTtlHours,
    deadManMinutes: stricterDeadManMinutes(base.deadManMinutes, restriction.deadManMinutes),
    remoteRelay: base.remoteRelay && restriction.remoteRelay,
    requireSignedReleaseToken: base.requireSignedReleaseToken || restriction.requireSignedReleaseToken,
  };
}

/**
 * What a restricting row that cannot be read stands for: the most isolating
 * settings. No extra permits, no relay, a signed release token required and no
 * dead-man window. The default isolation length keeps the base's value.
 */
export function containmentRestrictionFallback(base: ContainmentInlineSettings): ContainmentInlineSettings {
  return { ...base, extraAllow: [], remoteRelay: false, requireSignedReleaseToken: true, deadManMinutes: 0 };
}

/**
 * `base` narrowed by a restricting row's stored settings. An unreadable row
 * stands for `containmentRestrictionFallback(base)`. Shared by the resolver and
 * by the views that show an administrator what the device gets.
 */
export function applyContainmentRestriction(
  base: ContainmentInlineSettings,
  restrictionInline: unknown,
): { settings: ContainmentInlineSettings; restrictionValid: boolean; issues: string[] } {
  const parsed = containmentInlineSettingsSchema.safeParse(restrictionInline);
  if (!parsed.success) {
    return {
      settings: stricterContainmentSettings(base, containmentRestrictionFallback(base)),
      restrictionValid: false,
      // Paths only: messages can contain rejected values or unknown key names.
      issues: parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'),
    };
  }
  return { settings: stricterContainmentSettings(base, parsed.data), restrictionValid: true, issues: [] };
}

/** A winning row's settings as the resolver reads them: unreadable or absent means the fixed defaults. */
export function containmentBaseFromWinner(winnerInline: unknown | undefined): ContainmentInlineSettings {
  if (winnerInline === undefined) return containmentInlineSettingsSchema.parse(CONTAINMENT_POLICY_DEFAULTS);
  const parsed = containmentInlineSettingsSchema.safeParse(winnerInline);
  return parsed.success ? parsed.data : containmentInlineSettingsSchema.parse(CONTAINMENT_POLICY_DEFAULTS);
}
