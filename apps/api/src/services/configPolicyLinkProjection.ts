import { inArray } from 'drizzle-orm';
import { db } from '../db';
import { configurationPolicies } from '../db/schema';
import type { AuthContext } from '../middleware/auth';

/**
 * Display-safe projection of a partner-wide policy's feature links for an
 * organization-scope reader. The read predicate admits org scope to the
 * MSP-managed policies that apply to its organization, and the policy detail
 * embeds a partner-wide parent, so an org admin can see what governs its
 * devices. The MSP-authored command text, script parameters and request
 * details, and the delivery and escalation ids, are not needed for that and
 * are withheld, as the monitor read projection does
 * (services/monitors/monitorService.ts). Org scope cannot edit these links
 * (policyAccessCondition hides partner-wide policies from its writes), so the
 * projection never feeds a save.
 */
const PARTNER_WIDE_LINK_WITHHELD_KEYS = new Set([
  'command',
  'parameters',
  'scriptContent',
  'headers',
  'expectedBody',
  'notificationChannelId',
  'notificationChannelIds',
  'channelIds',
  'deliveryChannelIds',
  'escalationPolicyId',
]);
const PROJECTION_MAX_DEPTH = 12;

/** Whether any withheld key occurs in `value` (to the projection's depth). */
function holdsWithheldLinkKey(value: unknown, depth = 0): boolean {
  if (depth > PROJECTION_MAX_DEPTH) return true;
  if (Array.isArray(value)) return value.some((entry) => holdsWithheldLinkKey(entry, depth + 1));
  if (!value || typeof value !== 'object' || value instanceof Date) return false;
  return Object.entries(value as Record<string, unknown>).some(([key, entry]) =>
    PARTNER_WIDE_LINK_WITHHELD_KEYS.has(key) || holdsWithheldLinkKey(entry, depth + 1));
}

function withoutWithheldLinkKeys(value: unknown, depth = 0): unknown {
  if (depth > PROJECTION_MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((entry) => withoutWithheldLinkKeys(entry, depth + 1));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (PARTNER_WIDE_LINK_WITHHELD_KEYS.has(key)) continue;
    out[key] = withoutWithheldLinkKeys(entry, depth + 1);
  }
  return out;
}

/**
 * Marks a projected link that lost values. A symbol key: it survives an object
 * spread but never reaches a JSON response, so only server code (the policy
 * copy) can tell a link was projected.
 */
const VALUES_WITHHELD = Symbol('configPolicyLinkValuesWithheld');

/** True when the read projection removed values from this link. */
export function featureLinkValuesWithheld(link: unknown): boolean {
  return typeof link === 'object' && link !== null && (link as Record<symbol, unknown>)[VALUES_WITHHELD] === true;
}

/** Every read response that returns a policy's links passes them through this. */
export function projectFeatureLinksForReader<T extends { inlineSettings?: unknown }>(
  links: T[],
  policyOrgId: string | null,
  auth: Pick<AuthContext, 'scope'>,
): T[] {
  if (policyOrgId !== null || auth.scope !== 'organization') return links;
  return links.map((link) => {
    const projected = { ...link, inlineSettings: withoutWithheldLinkKeys(link.inlineSettings) };
    if (holdsWithheldLinkKey(link.inlineSettings)) {
      Object.defineProperty(projected, VALUES_WITHHELD, { value: true, enumerable: true });
    }
    return projected;
  });
}

type ProjectableFeature = {
  inlineSettings?: unknown;
  sourceLevel?: string;
  sourcePolicyId: string;
  inheritedFromPolicyId?: string | null;
};
type ProjectableEffectiveConfig = {
  features: Record<string, ProjectableFeature>;
  restrictOnlyFeatures?: Partial<Record<string, ProjectableFeature>>;
};

/** The policy whose link supplied the settings: the parent for an inherited row. */
function authoringPolicyId(feature: ProjectableFeature): string {
  return feature.inheritedFromPolicyId ?? feature.sourcePolicyId;
}

function isBreezeDefault(feature: ProjectableFeature): boolean {
  return feature.sourceLevel === 'default';
}

/**
 * The effective-configuration reads (GET and POST /effective/:deviceId, the
 * assistant's get_effective_configuration and preview_configuration_change)
 * pass the resolved configuration through this before answering. For an
 * organization-scope reader every feature whose settings were authored by a
 * policy that is not the organization's own (a partner-wide policy, or one
 * the reader cannot see, which fails closed) gets the display-safe link
 * projection above. The resolver itself (`resolveEffectiveConfig`) is not
 * changed: the remote-access policy, the remote session prompt and every
 * device-side consumer keep reading full values.
 */
export async function projectEffectiveConfigForAuth<T extends ProjectableEffectiveConfig>(
  result: T,
  auth: Pick<AuthContext, 'scope'>,
): Promise<T> {
  if (auth.scope !== 'organization') return result;

  const all = [
    ...Object.values(result.features),
    ...Object.values(result.restrictOnlyFeatures ?? {}),
  ].filter((feature): feature is ProjectableFeature => Boolean(feature) && !isBreezeDefault(feature!));
  const ids = [...new Set(all.map(authoringPolicyId))];
  const orgOwned = new Set<string>();
  if (ids.length > 0) {
    // In the caller's own request context: an id it cannot read is not
    // org-owned for this purpose, so its settings are projected.
    const rows = await db
      .select({ id: configurationPolicies.id, orgId: configurationPolicies.orgId })
      .from(configurationPolicies)
      .where(inArray(configurationPolicies.id, ids));
    for (const row of rows) if (row.orgId !== null) orgOwned.add(row.id);
  }

  const project = <F extends ProjectableFeature>(feature: F): F =>
    isBreezeDefault(feature) || orgOwned.has(authoringPolicyId(feature))
      ? feature
      : { ...feature, inlineSettings: withoutWithheldLinkKeys(feature.inlineSettings) };

  const features = Object.fromEntries(
    Object.entries(result.features).map(([key, feature]) => [key, project(feature)]),
  ) as T['features'];
  const restrictOnlyFeatures = result.restrictOnlyFeatures
    ? Object.fromEntries(
        Object.entries(result.restrictOnlyFeatures).map(([key, feature]) => [key, feature ? project(feature) : feature]),
      ) as T['restrictOnlyFeatures']
    : undefined;
  return {
    ...result,
    features,
    ...(restrictOnlyFeatures ? { restrictOnlyFeatures } : {}),
  };
}
