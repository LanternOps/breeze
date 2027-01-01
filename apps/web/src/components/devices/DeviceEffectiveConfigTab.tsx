import { Fragment, useCallback, useEffect, useState } from "react";
import {
  Boxes,
  ClipboardCheck,
  Cloud,
  FileSearch,
  HardDrive,
  Clock,
  Container,
  History,
  Layers,
  LifeBuoy,
  PackageCheck,
  Radar,
  RefreshCw,
  ScrollText,
  Shield,
  ShieldCheck,
  ShieldAlert,
  ShieldBan,
  Usb,
  Wrench,
  Trash2,
  Zap,
  type LucideIcon,
  Cpu,
  KeyRound,
  MonitorSmartphone,
  Power,
} from "lucide-react";

import type { ConfigFeatureType } from "@breeze/shared";

import { friendlyFetchError } from "../../lib/utils";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { i18n } from "../../lib/i18n";
import { configFeatureLabel, configTargetLevelLabel } from "../configurationPolicies/configPolicyLabels";
import { useStoredName } from "../configurationPolicies/featureTabs/useStoredName";
import { useReadEntity } from "../configurationPolicies/featureTabs/entityReads";
import { FEATURE_META } from "../configurationPolicies/featureTabs/types";
import { useJwtClaims } from "../../lib/authScope";
import EffectiveContainmentSummary from "./EffectiveContainmentSummary";
import EffectiveRestrictionNotice, { type AppliedRestriction } from "./EffectiveRestrictionNotice";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import { policyHash } from "../peripherals/peripheralView";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { RestrictingGroup, Slot, SourceName, useSourceNames, type PolicySource } from "./effectiveConfigSources";
import { canOpenPolicy, lostClauses, type PolicyOwners } from "./effectiveConfigPrecedence";
import { OEM_VENDOR_NAMES } from "./vendorUpdatesApi";
import type { OemLane } from "@breeze/shared";

// ── Types ────────────────────────────────────────────────────────────

// Every canonical feature type (single source of truth in @breeze/shared) has
// its label and icon here: a new one makes EFFECTIVE_FEATURE_META below fail to
// compile until it is accounted for. (#2004)
type FeatureType = ConfigFeatureType;

// The two baselines that *apply* a value to an unassigned device (`applied: true`
// in policyBaselineDefaults.ts: remote_access defaults ON, pam is present with
// uacInterceptionEnabled:false). A 'default' source still means something is in
// effect, so they never stand in the "Not enforced" strip; they get a card when
// a real policy wins. The parity test keeps this list honest.
export const EFFECTIVE_CONFIG_APPLIED_BY_DEFAULT = [
  "remote_access",
  "pam",
] as const satisfies readonly FeatureType[];
const appliedByDefault = (ft: FeatureType) =>
  (EFFECTIVE_CONFIG_APPLIED_BY_DEFAULT as readonly FeatureType[]).includes(ft);

type AssignmentLevel =
  | "partner"
  | "organization"
  | "site"
  | "device_group"
  | "device"
  | "default";

type ResolvedFeature = {
  featureType: FeatureType;
  featurePolicyId: string | null;
  inlineSettings: Record<string, unknown> | null;
  sourceLevel: AssignmentLevel;
  sourceTargetId: string;
  sourcePolicyId: string;
  sourcePolicyName: string;
  sourcePriority: number;
  // #5080: present when the winning link came from the assigned policy's
  // PARENT (baseline) rather than the assigned policy's own link. Absent (not
  // just null) until W02 lands, and absent forever on a feature the child
  // policy links itself — this is provenance for ONE link, not a second
  // source. `sourcePolicyId`/`sourcePolicyName` above still describe the
  // ASSIGNED policy that won the assignment-level competition.
  inheritedFromPolicyId?: string | null;
  inheritedFromPolicyName?: string | null;
};

type InheritanceEntry = {
  level: AssignmentLevel;
  targetId: string;
  policyId: string;
  policyName: string;
  priority: number;
  featureTypes: FeatureType[];
};

type EffectiveConfiguration = {
  deviceId: string;
  features: Record<string, ResolvedFeature>;
  inheritanceChain: InheritanceEntry[];
  // #12306: who owns each winning and chain policy. Absent from an API a
  // release behind; a policy with no entry is shown without a link.
  policyOwners?: PolicyOwners;
  // A remote-access or containment policy that applies only as a restriction
  // (a group matching on details the device reports), with the settings the
  // device actually gets. Absent from an API a release behind.
  restrictions?: Partial<Record<AppliedRestriction["featureType"], AppliedRestriction>>;
};

// ── Constants ────────────────────────────────────────────────────────

// Single source of truth for which config-policy feature types this tab renders.
// It is exhaustive over FeatureType (tsc fails if a union member lacks an entry),
// and ALL_FEATURE_TYPES below is derived from its keys, so a type can never be
// silently dropped from the grid — the original bug, where a resolved `warranty`
// feature rendered no card because it was absent from a hand-maintained list.
//
// Labels come from the shared, translated set (configPolicyLabels), so a card
// names a feature exactly as the policy editor's tab does (#12306). Icons stay
// local. Exported for the label parity test (configPolicyLabels.test.ts).
export const EFFECTIVE_FEATURE_META: Record<FeatureType, { readonly label: string; Icon: LucideIcon }> = {
  patch: { get label() { return configFeatureLabel("patch"); }, Icon: PackageCheck },
  monitors: { get label() { return configFeatureLabel("monitors"); }, Icon: Radar },
  automation: { get label() { return configFeatureLabel("automation"); }, Icon: Zap },
  maintenance: { get label() { return configFeatureLabel("maintenance"); }, Icon: Wrench },
  compliance: { get label() { return configFeatureLabel("compliance"); }, Icon: ClipboardCheck },
  security: { get label() { return configFeatureLabel("security"); }, Icon: Shield },
  backup: { get label() { return configFeatureLabel("backup"); }, Icon: HardDrive },
  warranty: { get label() { return configFeatureLabel("warranty"); }, Icon: ShieldCheck },
  software_policy: { get label() { return configFeatureLabel("software_policy"); }, Icon: Boxes },
  sensitive_data: { get label() { return configFeatureLabel("sensitive_data"); }, Icon: FileSearch },
  peripheral_control: { get label() { return configFeatureLabel("peripheral_control"); }, Icon: Usb },
  event_log: { get label() { return configFeatureLabel("event_log"); }, Icon: ScrollText },
  helper: { get label() { return configFeatureLabel("helper"); }, Icon: LifeBuoy },
  onedrive_helper: { get label() { return configFeatureLabel("onedrive_helper"); }, Icon: Cloud },
  vulnerability: { get label() { return configFeatureLabel("vulnerability"); }, Icon: ShieldAlert },
  device_lifecycle: { get label() { return configFeatureLabel("device_lifecycle"); }, Icon: Trash2 },
  hardware_monitoring: { get label() { return configFeatureLabel("hardware_monitoring"); }, Icon: HardDrive },
  time_sync: { get label() { return configFeatureLabel("time_sync"); }, Icon: Clock },
  workload_inventory: { get label() { return configFeatureLabel("workload_inventory"); }, Icon: Container },
  system_protection: { get label() { return configFeatureLabel("system_protection"); }, Icon: History },
  security_agents: { get label() { return configFeatureLabel("security_agents"); }, Icon: ShieldCheck },
  containment: { get label() { return configFeatureLabel("containment"); }, Icon: ShieldBan },
  oem_updates: { get label() { return configFeatureLabel("oem_updates"); }, Icon: Cpu },
  wake_on_lan: { get label() { return configFeatureLabel("wake_on_lan"); }, Icon: Power },
  remote_access: { get label() { return configFeatureLabel("remote_access"); }, Icon: MonitorSmartphone },
  pam: { get label() { return configFeatureLabel("pam"); }, Icon: KeyRound },
};

// Display order = EFFECTIVE_FEATURE_META insertion order. Derived (not hand-listed) so the
// grid stays in lockstep with EFFECTIVE_FEATURE_META and can't silently omit a type.
// Exported for the parity test (DeviceEffectiveConfigTab.featureParity.test.ts).
export const ALL_FEATURE_TYPES = Object.keys(EFFECTIVE_FEATURE_META) as FeatureType[];


// ── Helpers ──────────────────────────────────────────────────────────

/**
 * The containment settings to list on the card: what the device gets when a
 * restriction narrows the winner, else the winner's own. The view-only
 * `restrictionUnreadable` flag is dropped so the strict schema still parses.
 */
function containmentShown(winner: unknown, restriction: AppliedRestriction | undefined): unknown {
  if (!restriction) return winner;
  const { restrictionUnreadable: _flag, ...settings } = restriction.appliedSettings;
  return settings;
}

type SettingsSummaryItem = { label: string; value: string };

const tab = (key: string, options?: Record<string, unknown>): string =>
  i18n.t(/* i18n-dynamic */ `devices:deviceEffectiveConfigTab.${key}`, options);

/** The translated name of a setting; a key without one is shown as words. */
function settingLabel(key: string): string {
  for (const group of ["fields", "restriction.settings"]) {
    const path = `devices:deviceEffectiveConfigTab.${group}.${key}`;
    if (i18n.exists(path)) return i18n.t(/* i18n-dynamic */ path);
  }
  const words = key.replace(/_/g, " ").replace(/([A-Z])/g, " $1").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const yesNo = (value: boolean) => tab(value ? "values.yes" : "values.no");

const weekday = (day: string): string => {
  const path = `policies:configurationPolicies.featureTabs.vendorUpdatesTab.days.${day}`;
  return i18n.exists(path) ? i18n.t(/* i18n-dynamic */ path) : day;
};

// #9565: the fields that describe each feature at a glance, in display order.
// Without a pick list the summary followed JSONB key order, so the Maintenance
// card led with "Timezone / Recurrence / Notify On End" and never showed the
// duration. Picked keys that are absent are skipped and the remaining slots
// fall back to key order; a feature with no entry keeps key order entirely.
const FEATURE_SUMMARY_KEYS: Partial<Record<FeatureType, readonly string[]>> = {
  maintenance: ["windowStart", "durationHours", "recurrence", "timezone"],
  patch: ["scheduleFrequency", "scheduleTime", "rebootPolicy", "sources"],
  warranty: ["enabled", "warnDays", "criticalDays"],
  event_log: ["minimumLevel", "retentionDays", "collectCategories", "collectionIntervalMinutes"],
  backup: ["backupMode", "destinationConfigId", "paths"],
  sensitive_data: ["detectionClasses", "scheduleType", "intervalMinutes", "cron"],
};

/** Reorders `settings` so the picked keys come first; the rest keep key order. */
function orderSummaryEntries(
  settings: Record<string, unknown>,
  pickedKeys: readonly string[] | undefined,
): Array<[string, unknown]> {
  const entries = Object.entries(settings);
  if (!pickedKeys || pickedKeys.length === 0) return entries;
  const picked = pickedKeys
    .filter((key) => Object.prototype.hasOwnProperty.call(settings, key))
    .map((key): [string, unknown] => [key, settings[key]]);
  const pickedSet = new Set(pickedKeys);
  return [...picked, ...entries.filter(([key]) => !pickedSet.has(key))];
}

/** The words the policy editors store as a setting's value; anything else is shown as stored. */
const SETTING_WORDS = new Set([
  "daily", "weekly", "monthly", "once", "never", "always", "if_required", "maintenance_window",
  "manual", "interval", "info", "warning", "error", "critical", "monitor", "auto",
]);
/** A name somebody typed can equal one of those words. */
const FREE_TEXT_SETTINGS = new Set(["name", "title", "description"]);

function summarizeSettings(
  settings: Record<string, unknown> | null,
  t: TFunction,
  pickedKeys?: readonly string[],
): SettingsSummaryItem[] {
  if (!settings || Object.keys(settings).length === 0) return [];
  const items: SettingsSummaryItem[] = [];
  for (const [key, value] of orderSummaryEntries(settings, pickedKeys)) {
    if (value === null || value === undefined) continue;
    const label = settingLabel(key);
    if (typeof value === "boolean") {
      items.push({ label, value: yesNo(value) });
    } else if (typeof value === "string" && SETTING_WORDS.has(value) && !FREE_TEXT_SETTINGS.has(key)) {
      items.push({ label, value: t(/* i18n-dynamic */ `deviceEffectiveConfigTab.settingValue.${value}`) });
    } else if (typeof value === "string" || typeof value === "number") {
      // Values render verbatim — never CSS-title-cased. A raw id/UUID (e.g.
      // destinationConfigId) must not have its hyphen-delimited segments
      // mangled by `text-transform: capitalize` (#7214, paper cut #27).
      items.push({ label, value: String(value) });
    } else if (Array.isArray(value)) {
      items.push({
        label,
        value: tab("values.items", { count: value.length }),
      });
    }
    if (items.length >= 4) break; // limit to 4 summary lines
  }
  return items;
}

// #7625: the patch feature's policy-level auto-approve fields are stored and
// shown, but the approval evaluator never consults them — with an update ring
// linked the ring decides, and without one only manual approvals apply. Showing
// "Auto approve: no" read as the effective setting, so the patch card drops
// them and states where approval actually comes from instead. #8187: the same
// holds for the legacy per-app `apps` list, which the linked ring now owns.
const PATCH_UNUSED_APPROVAL_KEYS = new Set([
  "autoApprove",
  "autoApproveSeverities",
  "autoApproveDeferralDays",
  "apps",
]);

// #11281: the generic dump showed the schema "version" and no schedule or vendors.
// State what the policy does: whether it is on, when it runs, and for which vendors.
function summarizeOemUpdates(settings: Record<string, unknown> | null): SettingsSummaryItem[] {
  if (!settings) return [];
  const items: SettingsSummaryItem[] = [];
  if (typeof settings.enabled === "boolean") {
    items.push({ label: settingLabel("enabled"), value: yesNo(settings.enabled) });
  }
  const schedule = settings.schedule;
  if (schedule && typeof schedule === "object") {
    const { weekOfMonth, dayOfWeek, windowStart, windowHours } = schedule as Record<string, unknown>;
    if (typeof weekOfMonth === "string" && typeof dayOfWeek === "string") {
      const weekPath = `policies:configurationPolicies.featureTabs.vendorUpdatesTab.weeks.${weekOfMonth}`;
      const names = {
        week: i18n.exists(weekPath) ? i18n.t(/* i18n-dynamic */ weekPath) : weekOfMonth,
        day: weekday(dayOfWeek),
      };
      items.push({
        label: settingLabel("schedule"),
        value:
          typeof windowStart === "string" && typeof windowHours === "number"
            ? tab("values.vendorScheduleWindow", { ...names, start: windowStart, hours: windowHours })
            : tab("values.vendorSchedule", names),
      });
    }
  }
  const vendors = settings.vendors;
  if (vendors && typeof vendors === "object") {
    const enabled = Object.entries(vendors as Record<string, unknown>)
      .filter(([, v]) => !!v && typeof v === "object" && (v as { enabled?: unknown }).enabled === true)
      .map(([lane]) => OEM_VENDOR_NAMES[lane as OemLane] ?? lane);
    items.push({ label: settingLabel("vendors"), value: enabled.length > 0 ? enabled.join(", ") : tab("values.noVendor") });
  }
  return items;
}

// #9574: the day a weekly / monthly window opens on rides on the recurrence
// line ("weekly on sat", "monthly on day 31"), so a Saturday and a Sunday window
// summarize differently without pushing timezone out of the four slots. The
// separate day keys are dropped; the one the recurrence does not read would
// only mislead.
function withMaintenanceDay(settings: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!settings) return settings;
  const { dayOfWeek, dayOfMonth, ...rest } = settings;
  if (rest.recurrence === "weekly" && typeof dayOfWeek === "string") {
    rest.recurrence = tab("values.weeklyOn", { day: weekday(dayOfWeek) });
  } else if (rest.recurrence === "monthly" && typeof dayOfMonth === "number") {
    rest.recurrence = tab("values.monthlyOnDay", { day: dayOfMonth });
  }
  return rest;
}

function summarizeFeatureSettings(
  featureType: FeatureType,
  feature: ResolvedFeature,
  approvalItem: (ringLinked: boolean) => SettingsSummaryItem,
  t: TFunction,
): SettingsSummaryItem[] {
  if (featureType === "oem_updates") return summarizeOemUpdates(feature.inlineSettings);
  const pickedKeys = FEATURE_SUMMARY_KEYS[featureType];
  if (featureType === "maintenance") {
    return summarizeSettings(withMaintenanceDay(feature.inlineSettings), t, pickedKeys);
  }
  if (featureType !== "patch") return summarizeSettings(feature.inlineSettings, t, pickedKeys);
  const settings = feature.inlineSettings;
  const hasSettings = !!settings && Object.keys(settings).length > 0;
  if (!hasSettings && !feature.featurePolicyId) return [];
  const remaining = Object.fromEntries(
    Object.entries(settings ?? {}).filter(([key]) => !PATCH_UNUSED_APPROVAL_KEYS.has(key)),
  );
  return [approvalItem(!!feature.featurePolicyId), ...summarizeSettings(remaining, t, pickedKeys)].slice(0, 4);
}

/**
 * #9565: does this chain row supply the device's effective value for `ft`?
 * A row lists every feature its policy links, but only the closest winner
 * (see the resolver's level → priority → age ordering) actually applies.
 */
function chainEntryContributes(
  entry: InheritanceEntry,
  ft: FeatureType,
  features: Record<string, ResolvedFeature>,
): boolean {
  const winner = features[ft];
  return (
    !!winner &&
    winner.sourcePolicyId === entry.policyId &&
    winner.sourceLevel === entry.level &&
    winner.sourceTargetId === entry.targetId
  );
}

/** Their routes have a list and no read of one item, so a name cannot be asked for. */
const WITHOUT_ITEM_READ: ReadonlySet<FeatureType> = new Set<FeatureType>(["security", "sensitive_data"]);

/**
 * The item a feature takes from elsewhere (update ring, software policy ...),
 * by its name. A backup link holds a profile, older ones a destination.
 */
function LinkedItem({ featureType, id }: { featureType: FeatureType; id: string }) {
  const { t } = useTranslation("devices");
  const isBackup = featureType === "backup";
  const itemUrl = WITHOUT_ITEM_READ.has(featureType) ? undefined : (FEATURE_META[featureType].fetchUrl ?? undefined);
  const stored = useStoredName(isBackup ? "/backup/profiles" : itemUrl, id);
  const older = isBackup && stored.status === "unknown" && stored.missing;
  const olderStored = useStoredName(older ? FEATURE_META.backup.fetchUrl ?? undefined : undefined, id);
  const read = older ? olderStored : stored;
  if (read.status === "loading") return null;
  return (
    <p className="mt-2 text-xs text-muted-foreground" data-testid={`effective-config-linked-${featureType}`}>
      {read.status === "known"
        ? t("deviceEffectiveConfigTab.linkedItem", { name: read.name })
        : read.missing
          ? t("deviceEffectiveConfigTab.linkedItemMissing")
          : t("deviceEffectiveConfigTab.linkedItemUnreadable")}
    </p>
  );
}

type LinkedPeripheralPolicy = {
  deviceClass?: string;
  action?: string;
  isActive?: boolean;
  exceptions?: unknown[] | null;
};

/**
 * #12522: what the linked peripheral policy enforces. `LinkedItem` names the
 * policy and says when it cannot be read, so this stays silent until it can.
 */
function PeripheralRules({ id }: { id: string }) {
  const { t } = useTranslation("peripherals");
  const readEntity = useReadEntity();
  const [read, setRead] = useState<{ id: string; policy: LinkedPeripheralPolicy } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await readEntity(`/peripherals/policies/${encodeURIComponent(id)}`);
        const policy = res.ok ? (res.body?.data ?? res.body) : null;
        if (!cancelled && policy) setRead({ id, policy: policy as LinkedPeripheralPolicy });
      } catch (err) {
        console.error("[PeripheralRules] the linked policy could not be read:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, readEntity]);

  const policy = read?.id === id ? read.policy : null;
  if (!policy?.deviceClass || !policy.action) return null;
  const rows: SettingsSummaryItem[] = [
    {
      label: t("peripheralPolicyForm.deviceClass"),
      value: t(/* i18n-dynamic */ `peripheralPolicyForm.classes.${policy.deviceClass}`),
    },
    {
      label: t("peripheralPolicyForm.action"),
      value: t(/* i18n-dynamic */ `peripheralPolicyForm.actions.${policy.action}`),
    },
  ];
  if (policy.exceptions?.length) {
    rows.push({ label: t("peripheralPolicyForm.exceptions"), value: String(policy.exceptions.length) });
  }
  if (policy.isActive === false) {
    rows.push({ label: settingLabel("enabled"), value: yesNo(false) });
  }
  return (
    <div className="mt-3 rounded-md border bg-muted/30 px-3 py-2" data-testid="effective-config-peripheral-rules">
      <ul className="space-y-0.5 text-xs text-muted-foreground">
        {rows.map((row) => (
          <li key={row.label}>
            {row.label}: {row.value}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Everything the page says a policy is assigned to. */
function sourcesOf(data: EffectiveConfiguration | null): PolicySource[] {
  if (!data) return [];
  return [
    ...Object.values(data.features).map((f) => ({ level: f.sourceLevel, targetId: f.sourceTargetId })),
    ...data.inheritanceChain.map(({ level, targetId }) => ({ level, targetId })),
    ...Object.values(data.restrictions ?? {}).map((r) => ({ level: r.sourceLevel, targetId: r.sourceTargetId })),
  ];
}

// ── Component ────────────────────────────────────────────────────────

type DeviceEffectiveConfigTabProps = {
  deviceId: string;
};

export default function DeviceEffectiveConfigTab({
  deviceId,
}: DeviceEffectiveConfigTabProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation("devices");
  const jwtClaims = useJwtClaims();
  const [data, setData] = useState<EffectiveConfiguration | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const sourceNames = useSourceNames(sourcesOf(data), data);

  const fetchEffectiveConfig = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth(
        `/configuration-policies/effective/${deviceId}`,
      );
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      setData(await response.json());
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchEffectiveConfig();
  }, [fetchEffectiveConfig]);

  // ── Loading state ──────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceEffectiveConfigTab.loadingEffectiveConfiguration")}
          </p>
        </div>
      </div>
    );
  }

  // ── Error state ────────────────────────────────────────────────────

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchEffectiveConfig}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceEffectiveConfigTab.retry")}{" "}
        </button>
      </div>
    );
  }

  // ── Empty state ────────────────────────────────────────────────────

  const hasRealFeatures = data
    ? Object.values(data.features).some(
        (f) => f.sourceLevel !== "default" || f.featureType === "hardware_monitoring",
      )
    : false;
  const hasRestrictions = !!data?.restrictions && Object.keys(data.restrictions).length > 0;
  if (!data || (!hasRealFeatures && !hasRestrictions)) {
    return (
      <div className="rounded-lg border bg-card p-8 text-center shadow-xs">
        <Layers className="mx-auto h-10 w-10 text-muted-foreground/50" />
        <h3 className="mt-4 font-semibold">
          {t("deviceEffectiveConfigTab.noConfigurationPolicies")}
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(
            "deviceEffectiveConfigTab.noConfigurationPoliciesAreCurrentlyAssigned",
          )}{" "}
        </p>
        <a
          href="/configuration-policies"
          className="mt-4 inline-block rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceEffectiveConfigTab.goToConfigPolicies")}{" "}
        </a>
        <a
          href="/configuration-policies/defaults"
          className="mt-2 inline-block text-sm font-medium text-primary hover:underline"
        >
          {t("deviceEffectiveConfigTab.viewBreezeDefaults")}{" "}
        </a>
      </div>
    );
  }

  const { features, inheritanceChain, policyOwners, restrictions } = data;
  // The Breeze Defaults layer (level 'default') is not a policy and has no page;
  // Hardware Monitoring renders an enforced card from it, so guard on level.
  const canOpen = (policyId: string, level: AssignmentLevel) =>
    level !== "default" && canOpenPolicy(policyId, policyOwners, jwtClaims);
  const policyName = (policyId: string, name: string, level: AssignmentLevel, testId?: string) =>
    canOpen(policyId, level) ? (
      <a
        href={`/configuration-policies/${policyId}`}
        data-testid={testId}
        className="font-medium text-primary hover:underline"
      >
        {name}
      </a>
    ) : (
      <span className="font-medium text-foreground">{name}</span>
    );
  // Whose peripheral policy it is does not come with a restriction, so only a
  // person who can open any of them gets the link.
  const peripheralPolicy = (id: string, name: string | null) =>
    name && canOpenPolicy(id, undefined, jwtClaims) ? (
      <a href={`/peripherals${policyHash(id)}`} onClick={(event) => claimSamePageHashClick(event)} className={ENTITY_LINK_CLASS}>
        {name}
      </a>
    ) : (name ?? id);
  const restrictionNotice = (r: AppliedRestriction) => (
    <EffectiveRestrictionNotice
      restriction={r}
      policy={policyName(r.sourcePolicyId, r.sourcePolicyName, r.sourceLevel as AssignmentLevel, "effective-config-restriction-link")}
      group={
        <RestrictingGroup
          source={{ level: r.sourceLevel, targetId: r.sourceTargetId }}
          name={r.sourceTargetName}
          known={sourceNames}
        />
      }
      peripheralPolicy={peripheralPolicy}
    />
  );
  // The synthetic "Breeze Defaults" layer (level 'default') is excluded from the
  // assigned-policy count AND the inheritance-chain table below — it is not a real
  // assigned policy and has no policy page to link to. Its feature types instead
  // collapse into the "Not enforced — using Breeze Defaults" strip, and the
  // dedicated /configuration-policies/defaults page covers them in full.
  const assignedChain = inheritanceChain.filter((e) => e.level !== "default");
  const configuredTypes = ALL_FEATURE_TYPES.filter((ft) => features[ft]);
  // Split enforced (a real assigned policy wins) from baseline fall-through.
  // Remote access and privileged access apply a value by default as well, so
  // their 'default' source is neither (see the constant's note).
  // Hardware collection is applied even when its source is Breeze Defaults.
  const enforcedTypes = configuredTypes.filter(
    (ft) => features[ft]!.sourceLevel !== "default" || ft === "hardware_monitoring",
  );
  const baselineTypes = configuredTypes.filter(
    (ft) => features[ft]!.sourceLevel === "default" && ft !== "hardware_monitoring" && !appliedByDefault(ft),
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold">
            {t("deviceEffectiveConfigTab.effectiveConfiguration")}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t("deviceEffectiveConfigTab.summaryPolicies", { count: assignedChain.length })}{" "}
            · {t("deviceEffectiveConfigTab.summaryFeatures", { count: enforcedTypes.length })}
          </p>
        </div>
        <button
          type="button"
          onClick={fetchEffectiveConfig}
          className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("deviceEffectiveConfigTab.refresh")}{" "}
        </button>
      </div>

      {/* A restriction on a feature with no winning card is shown here (#14069);
          with one, on the card. */}
      {restrictions?.remote_access && !enforcedTypes.includes("remote_access") && restrictionNotice(restrictions.remote_access)}
      {restrictions?.containment && !enforcedTypes.includes("containment") && restrictionNotice(restrictions.containment)}
      {restrictions?.peripheral_control && !enforcedTypes.includes("peripheral_control") && restrictionNotice(restrictions.peripheral_control)}

      {/* Enforced feature cards — only features a real assigned policy wins. */}
      {enforcedTypes.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {enforcedTypes.map((ft) => {
            const feature = features[ft]!;
            const { label, Icon } = EFFECTIVE_FEATURE_META[ft];
            const isContainment = ft === "containment";
            // Containment renders its destination list instead of the generic key/value summary.
            const settings = isContainment
              ? []
              : summarizeFeatureSettings(ft, feature, (ringLinked) => ({
                  label: t("deviceEffectiveConfigTab.patchApproval.label"),
                  value: ringLinked
                    ? t("deviceEffectiveConfigTab.patchApproval.byRing")
                    : t("deviceEffectiveConfigTab.patchApproval.manualOnly"),
                }), t);

            return (
              <div
                key={ft}
                data-testid={isContainment ? "effective-config-containment-card" : undefined}
                className="rounded-lg border bg-card p-5 shadow-xs"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Icon className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h4 className="font-semibold">{label}</h4>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t("deviceEffectiveConfigTab.from")}{" "}
                      {policyName(
                        feature.sourcePolicyId,
                        feature.sourcePolicyName,
                        feature.sourceLevel,
                        "effective-config-winner-link",
                      )}
                      {" · "}
                      <span data-testid="effective-config-winner-level">
                        {t("deviceEffectiveConfigTab.viaLevel", {
                          level: configTargetLevelLabel(feature.sourceLevel),
                        })}
                      </span>
                      <SourceName
                        source={{ level: feature.sourceLevel, targetId: feature.sourceTargetId }}
                        known={sourceNames}
                        wrap={(name) => <> ({name})</>}
                      />
                    </p>
                    {!canOpen(feature.sourcePolicyId, feature.sourceLevel) &&
                      policyOwners?.[feature.sourcePolicyId] === "partner" && (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t("deviceEffectiveConfigTab.managedByYourMsp")}
                        </p>
                      )}
                    {feature.inheritedFromPolicyId && (
                      <p
                        data-testid="effective-config-inherited-from"
                        className="mt-0.5 text-xs text-muted-foreground"
                      >
                        <Trans
                          t={t}
                          i18nKey="deviceEffectiveConfigTab.inheritedFrom"
                          components={{
                            policy: (
                              <Slot
                                node={feature.inheritedFromPolicyName
                                  ? policyName(feature.inheritedFromPolicyId, feature.inheritedFromPolicyName, feature.sourceLevel)
                                  : feature.inheritedFromPolicyId}
                              />
                            ),
                          }}
                        />
                      </p>
                    )}
                  </div>
                </div>

                {/* Settings summary */}
                {settings.length > 0 && (
                  <div className="mt-3 rounded-md border bg-muted/30 px-3 py-2">
                    <ul className="space-y-0.5 text-xs text-muted-foreground">
                      {settings.map((s) => (
                        <li key={s.label}>
                          <span>{s.label}</span>
                          {": "}
                          <span>{s.value}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {isContainment && (
                  <EffectiveContainmentSummary
                    inlineSettings={containmentShown(feature.inlineSettings, restrictions?.containment)}
                  />
                )}
                {isContainment && restrictions?.containment && restrictionNotice(restrictions.containment)}
                {ft === "remote_access" && restrictions?.remote_access && restrictionNotice(restrictions.remote_access)}
                {ft === "peripheral_control" && restrictions?.peripheral_control && restrictionNotice(restrictions.peripheral_control)}

                {ft === "peripheral_control" && feature.featurePolicyId && (
                  <PeripheralRules id={feature.featurePolicyId} />
                )}

                {/* Feature policy reference */}
                {feature.featurePolicyId && <LinkedItem featureType={ft} id={feature.featurePolicyId} />}
              </div>
            );
          })}
        </div>
      )}

      {/* Not-enforced baseline features — collapsed into one compact strip so the
          page highlights what's actually applied instead of a wall of grey cards. */}
      {baselineTypes.length > 0 && (
        <div data-testid="effective-config-not-enforced" className="rounded-lg border bg-card p-5 shadow-xs">
          <div className="flex items-center gap-2">
            <h4 className="text-sm font-semibold text-muted-foreground">
              {t("deviceEffectiveConfigTab.notEnforced")}
            </h4>
            <span className="text-xs text-muted-foreground">
              {t("deviceEffectiveConfigTab.usingBreezeDefaults")}
            </span>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {baselineTypes.map((ft) => {
              const { label, Icon } = EFFECTIVE_FEATURE_META[ft];
              return (
                <span
                  key={ft}
                  className="inline-flex items-center gap-1.5 rounded-full border bg-muted/30 px-2.5 py-1 text-xs text-muted-foreground"
                >
                  <Icon className="h-3.5 w-3.5 text-muted-foreground/70" />
                  {label}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Precedence — real assigned policies only (the synthetic
          "Breeze Defaults" node is excluded; see assignedChain above). */}
      {assignedChain.length > 0 && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h4 className="font-semibold mb-3">
            {t("deviceEffectiveConfigTab.inheritanceChain")}
          </h4>
          <p
            data-testid="precedence-legend"
            className="mb-4 text-xs text-muted-foreground"
          >
            {t("deviceEffectiveConfigTab.precedenceLegend")}
          </p>
          <div className="overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">
                    {t("deviceEffectiveConfigTab.priority")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceEffectiveConfigTab.level")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceEffectiveConfigTab.policy2")}
                  </th>
                  <th className="px-4 py-3">
                    {t("deviceEffectiveConfigTab.features")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {assignedChain.map((entry) => {
                  const losses = lostClauses(entry, features as Partial<Record<FeatureType, ResolvedFeature>>);
                  return (
                  <tr
                    key={`${entry.policyId}-${entry.level}-${entry.targetId}`}
                    className="text-sm"
                  >
                    <td className="px-4 py-3 text-muted-foreground">
                      {entry.priority}
                    </td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center rounded-full border bg-muted/50 px-2.5 py-1 text-xs font-medium capitalize">
                        {configTargetLevelLabel(entry.level)}
                      </span>
                      <SourceName source={entry} known={sourceNames} wrap={(name) => <div className="mt-1">{name}</div>} />
                    </td>
                    <td className="px-4 py-3">
                      {policyName(entry.policyId, entry.policyName, entry.level)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {entry.featureTypes.map((ft) => {
                          const label = EFFECTIVE_FEATURE_META[ft]?.label ?? ft;
                          if (chainEntryContributes(entry, ft, features)) {
                            return (
                              <span
                                key={ft}
                                data-testid="chain-feature-contributed"
                                className="inline-flex items-center rounded-full border bg-muted/50 px-2 py-0.5 text-xs text-foreground"
                              >
                                {label}
                              </span>
                            );
                          }
                          // A closer policy won this feature: keep the chip so
                          // the row still shows what the policy links, but grey
                          // it out and name the winner.
                          return (
                            <span
                              key={ft}
                              data-testid="chain-feature-overridden"
                              title={t("deviceEffectiveConfigTab.featureOverriddenBy", {
                                policy: features[ft]?.sourcePolicyName ?? "",
                              })}
                              className="inline-flex items-center rounded-full border border-dashed px-2 py-0.5 text-xs text-muted-foreground/70 line-through"
                            >
                              {label}
                            </span>
                          );
                        })}
                      </div>
                      {/* Why this row lost, visible: the chips' title is a
                          tooltip that touch and keyboard users never see. */}
                      {losses.length > 0 && (
                        <p
                          data-testid="chain-row-lost-reason"
                          className="mt-1.5 text-xs text-muted-foreground"
                        >
                          {losses.map((loss, index) => (
                            <Fragment key={`${loss.winnerPolicyId}-${loss.reason}-${index}`}>
                              {index > 0 && " "}
                              <Trans
                                t={t}
                                i18nKey="deviceEffectiveConfigTab.lostClause"
                                values={{
                                  features: loss.featureTypes.map((ft) => EFFECTIVE_FEATURE_META[ft]?.label ?? ft).join(", "),
                                  reason: t(/* i18n-dynamic */ `deviceEffectiveConfigTab.lostReasons.${loss.reason}`),
                                }}
                                components={{ policy: <Slot node={policyName(loss.winnerPolicyId, loss.winnerPolicyName, entry.level)} /> }}
                              />
                            </Fragment>
                          ))}
                        </p>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
