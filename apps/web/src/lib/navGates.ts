import type { FeatureKey, PermissionGrant } from '@breeze/shared';
import { hasPermission } from './permissions';
import { isFeatureHiddenForViewer } from './featureMaturity';
import type { Permission } from '../stores/auth';

/**
 * Visibility gates shared by every nav-like surface (the sidebar and the
 * /settings catalogue, #6220). One predicate — `isNavGateVisible` — so the two
 * can never disagree about who sees an entry. UX only; the routes re-check
 * everything server-side.
 */
export interface NavGate {
  requiresAutopay?: boolean;
  /** Hidden unless the current user is a platform admin. */
  platformAdminOnly?: boolean;
  /**
   * Hidden when the JWT decodes to an organization's scope (`seenAsPartner`).
   * Undecodable tokens fall through to visible and the server re-checks.
   */
  partnerScopeOnly?: boolean;
  /** Shown only when the partner has AI for Office enabled. */
  requiresAiForOffice?: boolean;
  /** Shown only when the server has Wisp enabled (`wispEnabled` on /orgs/partners/me). */
  requiresWisp?: boolean;
  /** #5216 W01: gated on the SERVER's TOOL_SOURCES_ENABLED via /config. */
  requiresToolSources?: boolean;
  /** #5218: gated on the SERVER's FLOWS_ENABLED via /config. */
  requiresFlows?: boolean;
  /** Gated on the SERVER's PRE_ASSIGNMENT_ENROLLMENT_ENABLED via /config. */
  requiresPreAssignment?: boolean;
  /** The Patches page's Vendor updates tab: gated on the SERVER's `features.vendorUpdates` via /config. */
  requiresVendorUpdates?: boolean;
  /** The Correlations page: off while the header's organization has alert correlation switched off. */
  requiresAlertCorrelation?: boolean;
  /** Hidden unless the user holds this permission (hidden while loading). */
  requiredPermission?: PermissionGrant;
  /** Additional permissions the user must ALL hold (hidden while loading). */
  alsoRequiredPermissions?: readonly PermissionGrant[];
  /** Hidden unless the partner runs the named product module. */
  requiresModule?: 'service_management';
  /**
   * Hidden unless the user may administer partner-wide state
   * (`canManagePartnerWide` from /users/me — org_access 'all' or system).
   * Unknown counts as not capable: these are full-partner-admin surfaces.
   */
  requiresPartnerWideAdmin?: boolean;
  /**
   * The page refuses a partner user who is limited to some organizations, so
   * the entry is hidden from one (`canManagePartnerWide` false). A user of an
   * organization opens it; unknown counts as shown, the server's answer decides.
   */
  refusesLimitedPartnerUser?: boolean;
  /**
   * The holding area (#8318 §9): shown to a full partner admin with
   * `organizations:write` (the pre-assignment gates), or to a technician
   * while the partner's technician triage is on (`holdingAreaTriage`, from
   * `GET /pre-assignment/access`). Unknown counts as hidden.
   */
  requiresHoldingArea?: boolean;
  /**
   * Shown only when the named runtime extension is loaded for this user, i.e.
   * its registry entry contributes navigation under `/extensions/<name>/`
   * (`useExtensionNavigation`). Surfaces that don't read the registry leave
   * `loadedExtensions` unset, so these entries stay hidden there.
   */
  requiresExtension?: string;
  /**
   * Feature maturity registry key. A hidden key hides the entry unless the
   * server previews it; a beta key never hides, it only adds the Beta tag.
   */
  feature?: FeatureKey;
}

export interface NavGateContext {
  autopayEnabled?: boolean;
  isPlatformAdmin: boolean;
  permissions: Permission[] | undefined;
  /** Read lazily: only consulted for `partnerScopeOnly` entries. */
  getScope: () => string | null;
  toolSourcesEnabled: boolean;
  /** Only consulted for `requiresFlows` entries; unknown ⇒ hidden. */
  flowsEnabled?: boolean;
  /** Only consulted by the header search for the AI tasks page; unknown ⇒ hidden. */
  aiOperatorTasksEnabled?: boolean;
  /** Only consulted for `requiresPreAssignment` entries; unknown ⇒ hidden. */
  preAssignmentEnabled?: boolean;
  /** Only consulted for `requiresVendorUpdates` entries; unknown ⇒ hidden. */
  vendorUpdatesEnabled?: boolean;
  /** Only consulted for `requiresAlertCorrelation` entries; unknown ⇒ hidden. */
  alertCorrelationEnabled?: boolean;
  aiForOfficeEnabled: boolean;
  /** Only consulted for `requiresWisp` entries; unknown ⇒ hidden. */
  wispEnabled?: boolean;
  serviceManagementMode: string | null | undefined;
  /** From the auth store; only consulted for `requiresPartnerWideAdmin` and `refusesLimitedPartnerUser` entries. */
  canManagePartnerWide?: boolean;
  /** Only consulted for `requiresHoldingArea` entries; unknown ⇒ hidden for a technician. */
  holdingAreaTriage?: boolean;
  /** Extension names with loaded navigation; only consulted for `requiresExtension` entries; unknown ⇒ hidden. */
  loadedExtensions?: readonly string[];
  /** `previewFeatures` from /config (featuresStore). Absent counts as [], so every hidden feature stays hidden. */
  previewFeatures?: readonly string[];
}

/**
 * Where a nav entry links. An entry with `hrefWhenFlows` (the one Automations
 * entry, #12437) points there only while the server's Flows flag is known to be
 * on; unknown or off falls back to `href`, so nothing links a page that would
 * answer 404.
 */
export function navItemHref(
  item: { href: string; hrefWhenFlows?: string },
  flowsEnabled: boolean | undefined,
): string {
  return item.hrefWhenFlows && flowsEnabled === true ? item.hrefWhenFlows : item.href;
}

/**
 * What a scope is to the entries for partners: system scope passes the routes
 * that a partner passes, so it counts as one. Null: the token does not say.
 * The menu, the palette and the Integrations page all ask through
 * `isNavGateVisible`; none of them maps the scope itself.
 */
export function seenAsPartner(scope: string | null): boolean | null {
  return scope === null ? null : scope === 'partner' || scope === 'system';
}

export function isNavGateVisible(gate: NavGate, ctx: NavGateContext): boolean {
  if (gate.feature && isFeatureHiddenForViewer(gate.feature, ctx.previewFeatures)) return false;
  if (gate.requiresAutopay && ctx.autopayEnabled !== true) return false;
  if (gate.requiresModule === 'service_management' && ctx.serviceManagementMode !== 'native') return false;
  if (gate.requiresAiForOffice && !ctx.aiForOfficeEnabled) return false;
  if (gate.requiresWisp && ctx.wispEnabled !== true) return false;
  if (gate.requiresToolSources && !ctx.toolSourcesEnabled) return false;
  if (gate.requiresFlows && ctx.flowsEnabled !== true) return false;
  if (gate.requiresPreAssignment && ctx.preAssignmentEnabled !== true) return false;
  if (gate.requiresVendorUpdates && ctx.vendorUpdatesEnabled !== true) return false;
  if (gate.requiresAlertCorrelation && ctx.alertCorrelationEnabled !== true) return false;
  if (gate.requiresExtension && !ctx.loadedExtensions?.includes(gate.requiresExtension)) return false;
  if (gate.platformAdminOnly && !ctx.isPlatformAdmin) return false;
  if (gate.requiresPartnerWideAdmin && ctx.canManagePartnerWide !== true) return false;
  if (gate.refusesLimitedPartnerUser && ctx.canManagePartnerWide === false && seenAsPartner(ctx.getScope()) === true) return false;
  if (gate.requiresHoldingArea) {
    const fullAdmin = ctx.canManagePartnerWide === true && hasPermission(ctx.permissions, 'organizations', 'write');
    if (!fullAdmin && ctx.holdingAreaTriage !== true) return false;
  }
  if (gate.partnerScopeOnly && seenAsPartner(ctx.getScope()) === false) return false;
  if (gate.alsoRequiredPermissions?.some((p) => !hasPermission(ctx.permissions, p.resource, p.action))) {
    return false;
  }
  if (gate.requiredPermission) {
    if (!hasPermission(ctx.permissions, gate.requiredPermission.resource, gate.requiredPermission.action)) {
      return false;
    }
  }
  return true;
}
