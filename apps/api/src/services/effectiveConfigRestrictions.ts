/**
 * What an administrator is shown about a row that applies only as a
 * restriction.
 *
 * A `remote_access` or `containment` row assigned through a device group
 * keyed on fields the device reports about itself may restrict the device but
 * never grant it anything (`SELF_REPORTED_GROUP_RESTRICT_ONLY_FEATURE_TYPES`). The resolver
 * returns such a row in `restrictOnlyFeatures`, beside the winner. The views
 * (the device's Effective Configuration page and the assistant's effective
 * configuration tool) show it here: the restricting policy, the group it comes
 * through, and the settings the device actually gets, computed by the same
 * functions enforcement uses so the view and the device cannot disagree.
 *
 * `peripheral_control` (#14069): a link assigned to a group the device is a
 * stored member of but does not execute in (a reviewed group it waits in or
 * was dismissed from, a refused group) applies per device class only where it
 * is at least as strict as the winner (#13824 A3d). The view names that link,
 * says whether it applies in full after admission, and lists the device's rule
 * per device class from the peripheral resolver the push job uses.
 */
import { inArray } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { deviceGroups } from '../db/schema';
import type { EffectiveConfiguration, RestrictOnlyFeature } from './configurationPolicy';
import type { PeripheralPolicyAction } from '../db/schema';

export type RestrictedFeatureType = 'remote_access' | 'containment' | 'peripheral_control';

/** One device class of the device's peripheral rule, as the device gets it. */
export interface PeripheralClassAnswer {
  deviceClass: 'storage' | 'all_usb' | 'bluetooth' | 'thunderbolt';
  /** The peripheral policy the class's rule comes from. */
  policyId: string;
  policyName: string | null;
  action: PeripheralPolicyAction;
  /** The rule comes from the restricting link: the group's rule is at least as strict for this class. */
  fromRestriction: boolean;
}

export interface AppliedRestriction {
  featureType: RestrictedFeatureType;
  sourcePolicyId: string;
  sourcePolicyName: string;
  sourceLevel: string;
  /** The device group the restricting assignment targets. */
  sourceTargetId: string;
  /** That group's name; null when the caller cannot read it. */
  sourceTargetName: string | null;
  /**
   * The settings the device gets: the stricter of the winner (or the defaults)
   * and the restriction, setting by setting. `promptSettingsUnreadable` is set
   * (and the prompt keys left out) when a prompt settings row cannot be read;
   * a session start is refused in that case. `restrictionUnreadable` is set
   * when the restricting row cannot be read: for remote access every remote
   * capability is then off, for containment it stands for the most isolating
   * settings (no extra permits, a release token, no dead-man window).
   */
  appliedSettings: Record<string, unknown>;
  /**
   * The restricting group is a reviewed group the device is a stored member
   * of but not admitted to: the row applies in full once a person admits it.
   */
  appliesAfterAdmission?: true;
  /**
   * `peripheral_control` only: the device's rule per device class (only the
   * classes that have one; a class with no rule is allowed), in the order the
   * resolver gives them.
   */
  peripheralClasses?: PeripheralClassAnswer[];
  /** `peripheral_control` only: the per-class rule could not be read; `peripheralClasses` is absent. */
  peripheralClassesUnreadable?: true;
}

export type AppliedRestrictions = Partial<Record<RestrictedFeatureType, AppliedRestriction>>;

type ResolvedFeature = EffectiveConfiguration['features'][string];
type RestrictingFeature = RestrictOnlyFeature;

export async function describeAppliedRestrictions(
  effective: EffectiveConfiguration,
): Promise<AppliedRestrictions> {
  const remote = effective.restrictOnlyFeatures?.remote_access;
  const containment = effective.restrictOnlyFeatures?.containment;
  const peripheral = effective.restrictOnlyFeatures?.peripheral_control;
  if (!remote && !containment && !peripheral) return {};

  const groupIds = [...new Set([remote, containment, peripheral].flatMap((f) => (f ? [f.sourceTargetId] : [])))];
  // A failed name read leaves the names out; the restriction is still shown.
  // Savepoint-wrapped so the failure cannot abort the caller's transaction.
  let groupRows: Array<{ id: string; name: string }> = [];
  try {
    groupRows = await withDbTransaction(() => db
      .select({ id: deviceGroups.id, name: deviceGroups.name })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, groupIds)));
  } catch (err) {
    console.warn('[EffectiveConfig] restricting group names could not be read:', err instanceof Error ? err.message : err);
  }
  const groupNames = new Map(groupRows.map((row) => [row.id, row.name]));
  const describe = (featureType: AppliedRestriction['featureType'], restricting: RestrictingFeature, appliedSettings: Record<string, unknown>): AppliedRestriction => ({
    featureType,
    sourcePolicyId: restricting.sourcePolicyId,
    sourcePolicyName: restricting.sourcePolicyName,
    sourceLevel: restricting.sourceLevel,
    sourceTargetId: restricting.sourceTargetId,
    sourceTargetName: groupNames.get(restricting.sourceTargetId) ?? null,
    appliedSettings,
    ...(restricting.appliesAfterAdmission ? { appliesAfterAdmission: true as const } : {}),
  });

  const out: AppliedRestrictions = {};
  if (remote) out.remote_access = describe('remote_access', remote, await remoteAccessApplied(effective, remote));
  if (containment) {
    // The same functions resolveContainmentPolicy applies.
    const { applyContainmentRestriction, containmentBaseFromWinner } = await import('./containmentRestriction');
    const winner = effective.features.containment;
    const base = containmentBaseFromWinner(winner && winner.sourceLevel !== 'default' ? winner.inlineSettings : undefined);
    const { settings, restrictionValid } = applyContainmentRestriction(base, containment.inlineSettings);
    out.containment = describe('containment', containment, { ...settings, ...(restrictionValid ? {} : { restrictionUnreadable: true }) });
  }
  if (peripheral) out.peripheral_control = { ...describe('peripheral_control', peripheral, {}), ...(await peripheralApplied(effective, peripheral)) };
  return out;
}

/**
 * The device's peripheral rule per device class, from the resolver the push
 * job uses, each class marked when its rule comes from the restricting link.
 * A class's rule comes from that link only when the link's policy is not also
 * the winner's (then it applies whatever the group). A failed read is said, not
 * hidden: the per-class answer is left out and `peripheralClassesUnreadable`
 * set.
 */
async function peripheralApplied(
  effective: EffectiveConfiguration,
  restricting: RestrictingFeature,
): Promise<Pick<AppliedRestriction, 'peripheralClasses' | 'peripheralClassesUnreadable'>> {
  // Imported lazily, as above: the peripheral resolver pulls in the feature
  // resolver's graph.
  const { loadPeripheralClassRulesForDevice } = await import('./peripheralEffectivePolicy');
  let rules: Awaited<ReturnType<typeof loadPeripheralClassRulesForDevice>>;
  try {
    // Its own system context and connection, so a failure cannot abort the caller's transaction.
    rules = await loadPeripheralClassRulesForDevice(effective.deviceId);
  } catch (err) {
    console.warn(
      `[EffectiveConfig] peripheral rule of device ${effective.deviceId} could not be read:`,
      err instanceof Error ? err.message : err,
    );
    return { peripheralClassesUnreadable: true };
  }
  if (!rules) return { peripheralClassesUnreadable: true };
  const winner = effective.features.peripheral_control;
  const winnerPolicyId = winner && winner.sourceLevel !== 'default' ? winner.featurePolicyId : null;
  const restrictingPolicyId = restricting.featurePolicyId;
  return {
    peripheralClasses: rules.map((rule) => ({
      ...rule,
      fromRestriction: restrictingPolicyId !== null && rule.policyId === restrictingPolicyId && rule.policyId !== winnerPolicyId,
    })),
  };
}

async function remoteAccessApplied(
  effective: EffectiveConfiguration,
  restricting: ResolvedFeature,
): Promise<Record<string, unknown>> {
  // A synthesized defaults layer is "no winner", exactly as for enforcement.
  const winner = effective.features.remote_access;
  const asEnforced = {
    deviceId: effective.deviceId,
    features: (winner && winner.sourceLevel !== 'default' ? { remote_access: winner } : {}) as Record<string, ResolvedFeature>,
    restrictOnlyFeatures: { remote_access: restricting },
  };

  // Imported lazily: both modules pull in a large graph that the callers of
  // this view (and their unit tests) do not otherwise need.
  const { remoteAccessFromEffective } = await import('./remoteAccessPolicy');
  const { promptConfigFromEffective } = await import('../routes/remote/helpers');

  const { settings, restriction } = remoteAccessFromEffective(asEnforced, effective.deviceId);
  const appliedSettings: Record<string, unknown> = { ...settings };
  // The restricting row could not be read, so every remote capability is off.
  if (restriction?.unreadable) appliedSettings.restrictionUnreadable = true;
  try {
    // Savepoint-wrapped so a failed read cannot abort the caller's transaction.
    const prompt = await withDbTransaction(() => promptConfigFromEffective(effective.deviceId, asEnforced));
    Object.assign(appliedSettings, {
      sessionPromptMode: prompt.mode,
      consentUnavailableBehavior: prompt.consentUnavailableBehavior,
      notifyOnSessionEnd: prompt.notifyOnEnd,
      showActiveIndicator: prompt.showIndicator,
      technicianIdentityLevel: prompt.identityLevel,
      allowUserEndSession: prompt.allowUserEndSession,
    });
  } catch (err) {
    console.warn(
      `[EffectiveConfig] prompt settings for device ${effective.deviceId} could not be read:`,
      err instanceof Error ? err.message : err,
    );
    appliedSettings.promptSettingsUnreadable = true;
  }

  return appliedSettings;
}
