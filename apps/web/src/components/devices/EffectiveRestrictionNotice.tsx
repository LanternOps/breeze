import type { ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { ShieldMinus } from "lucide-react";
import "../../lib/i18n";
import { Slot } from "./effectiveConfigSources";
import { configFeatureLabel } from "../configurationPolicies/configPolicyLabels";

/** One device class of the device's peripheral rule, as the device gets it (#14069). */
export type PeripheralClassAnswer = {
  deviceClass: "storage" | "all_usb" | "bluetooth" | "thunderbolt";
  policyId: string;
  policyName: string | null;
  action: "allow" | "block" | "read_only" | "alert";
  /** The class's rule comes from the restricting group's policy. */
  fromRestriction: boolean;
};

/** GET /configuration-policies/effective/:deviceId → restrictions (one entry per restricted feature). */
export type AppliedRestriction = {
  featureType: "remote_access" | "containment" | "peripheral_control";
  sourcePolicyId: string;
  sourcePolicyName: string;
  sourceLevel: string;
  sourceTargetId: string;
  sourceTargetName: string | null;
  /** What the device gets: the stricter of the winner (or the defaults) and the restriction. */
  appliedSettings: Record<string, unknown>;
  /** The group is a reviewed group the device is not admitted to: the policy applies in full once it is. */
  appliesAfterAdmission?: true;
  /** Peripheral control: the device's rule per device class (classes with no rule are allowed). */
  peripheralClasses?: PeripheralClassAnswer[];
  /** Peripheral control: the rule per class could not be read. */
  peripheralClassesUnreadable?: true;
};

const REMOTE_ACCESS_TOGGLES = [
  "webrtcDesktop",
  "vncRelay",
  "remoteTools",
  "enableProxy",
  "autoEnableProxy",
  "clipboardHostToViewer",
  "clipboardViewerToHost",
  "blankWallpaper",
] as const;

const PROMPT_TOGGLES = ["notifyOnSessionEnd", "showActiveIndicator", "allowUserEndSession"] as const;

type Line = { key: string; label: string; value: ReactNode; note?: string };

/**
 * A remote-access or containment policy that reaches the device through a
 * group matching on details the device reports applies only as a
 * restriction. Names the restricting policy and the group, and lists the
 * settings the device actually gets (computed by the API with the functions
 * enforcement uses).
 *
 * Peripheral control (#14069): a policy that reaches the device through a
 * group it is a member of but does not run in applies only to the device
 * classes where it is at least as strict. Lists the device's rule per class,
 * marking the classes the group's policy decides.
 */
export default function EffectiveRestrictionNotice({
  restriction,
  policy,
  group,
  peripheralPolicy,
}: {
  restriction: AppliedRestriction;
  /** The restricting policy's name, linked when the viewer can open it. */
  policy: ReactNode;
  /** The name of the group it comes through, linked when it can be opened. */
  group: ReactNode;
  /** A peripheral policy's name, linked when the viewer can open it. */
  peripheralPolicy: (id: string, name: string | null) => ReactNode;
}) {
  const { t } = useTranslation(["devices", "peripherals"]);
  const s = restriction.appliedSettings;
  const onOff = (v: unknown) => (v === true ? t("deviceEffectiveConfigTab.restriction.on") : t("deviceEffectiveConfigTab.restriction.off"));
  const lines: Line[] = [];
  const unreadable: string[] = [];

  const label = (key: string) => t(/* i18n-dynamic */ `deviceEffectiveConfigTab.restriction.settings.${key}`);
  const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

  if (restriction.featureType === "remote_access") {
    if (s.restrictionUnreadable === true) unreadable.push(t("deviceEffectiveConfigTab.restriction.remoteRestrictionUnreadable"));
    for (const key of REMOTE_ACCESS_TOGGLES) {
      if (typeof s[key] === "boolean") lines.push({ key, label: label(key), value: onOff(s[key]) });
    }
    if (Array.isArray(s.defaultAllowedPorts)) {
      const ports = s.defaultAllowedPorts.filter(isCount);
      lines.push({
        key: "defaultAllowedPorts",
        label: label("defaultAllowedPorts"),
        value: ports.length > 0 ? ports.join(", ") : t("deviceEffectiveConfigTab.restriction.value.none"),
      });
    }
    if (isCount(s.maxConcurrentTunnels)) {
      lines.push({ key: "maxConcurrentTunnels", label: label("maxConcurrentTunnels"), value: String(s.maxConcurrentTunnels) });
    }
    if (isCount(s.idleTimeoutMinutes)) {
      // 0 or less means no idle limit.
      lines.push({
        key: "idleTimeoutMinutes",
        label: label("idleTimeoutMinutes"),
        value: s.idleTimeoutMinutes > 0
          ? t("deviceEffectiveConfigTab.restriction.value.minutes", { value: s.idleTimeoutMinutes })
          : t("deviceEffectiveConfigTab.restriction.value.never"),
      });
    }
    if (isCount(s.maxSessionDurationHours)) {
      lines.push({
        key: "maxSessionDurationHours",
        label: label("maxSessionDurationHours"),
        value: t("deviceEffectiveConfigTab.restriction.value.hours", { value: s.maxSessionDurationHours }),
      });
    }
    if (s.promptSettingsUnreadable === true) {
      unreadable.push(t("deviceEffectiveConfigTab.restriction.promptUnreadable"));
    } else {
      if (s.sessionPromptMode === "off" || s.sessionPromptMode === "notify" || s.sessionPromptMode === "consent") {
        lines.push({ key: "sessionPromptMode", label: t("deviceEffectiveConfigTab.restriction.settings.sessionPromptMode"), value: t(/* i18n-dynamic */ `deviceEffectiveConfigTab.restriction.promptMode.${s.sessionPromptMode}`) });
      }
      if (s.consentUnavailableBehavior === "block" || s.consentUnavailableBehavior === "proceed") {
        lines.push({ key: "consentUnavailableBehavior", label: t("deviceEffectiveConfigTab.restriction.settings.consentUnavailableBehavior"), value: t(/* i18n-dynamic */ `deviceEffectiveConfigTab.restriction.noAnswer.${s.consentUnavailableBehavior}`) });
      }
      for (const key of PROMPT_TOGGLES) {
        if (typeof s[key] === "boolean") lines.push({ key, label: label(key), value: onOff(s[key]) });
      }
      if (s.technicianIdentityLevel === "name_email" || s.technicianIdentityLevel === "name" || s.technicianIdentityLevel === "generic") {
        lines.push({
          key: "technicianIdentityLevel",
          label: label("technicianIdentityLevel"),
          value: t(/* i18n-dynamic */ `deviceEffectiveConfigTab.restriction.identity.${s.technicianIdentityLevel}`),
        });
      }
    }
  } else if (restriction.featureType === "peripheral_control") {
    if (restriction.peripheralClassesUnreadable === true) unreadable.push(t("deviceEffectiveConfigTab.restriction.peripheralClassesUnreadable"));
    for (const rule of restriction.peripheralClasses ?? []) {
      lines.push({
        key: rule.deviceClass,
        label: t(/* i18n-dynamic */ `peripherals:peripheralPoliciesList.classes.${rule.deviceClass}`),
        value: (
          <Trans
            t={t}
            i18nKey="deviceEffectiveConfigTab.restriction.peripheralRule"
            values={{ action: t(/* i18n-dynamic */ `peripherals:peripheralPoliciesList.actions.${rule.action}`) }}
            components={{ policy: <Slot node={peripheralPolicy(rule.policyId, rule.policyName)} /> }}
          />
        ),
        note: rule.fromRestriction ? t("deviceEffectiveConfigTab.restriction.peripheralFromRestriction") : undefined,
      });
    }
  } else {
    if (typeof s.requireSignedReleaseToken === "boolean") {
      lines.push({ key: "requireSignedReleaseToken", label: t("deviceEffectiveConfigTab.restriction.settings.requireSignedReleaseToken"), value: onOff(s.requireSignedReleaseToken) });
    }
    if (isCount(s.deadManMinutes)) {
      lines.push({
        key: "deadManMinutes",
        label: label("deadManMinutes"),
        value: s.deadManMinutes > 0
          ? t("deviceEffectiveConfigTab.restriction.value.minutes", { value: s.deadManMinutes })
          : t("deviceEffectiveConfigTab.restriction.off"),
      });
    }
    if (s.restrictionUnreadable === true) unreadable.push(t("deviceEffectiveConfigTab.restriction.restrictionUnreadable"));
  }

  const testId = `effective-config-restriction-${restriction.featureType}`;
  const isPeripheral = restriction.featureType === "peripheral_control";
  const explain = !isPeripheral
    ? t("deviceEffectiveConfigTab.restriction.explain")
    : restriction.appliesAfterAdmission
      ? t("deviceEffectiveConfigTab.restriction.peripheralExplainAdmission")
      : t("deviceEffectiveConfigTab.restriction.peripheralExplain");
  return (
    <div data-testid={testId} role="note" className="mt-3 rounded-md border bg-muted/30 px-3 py-2 text-xs">
      <p className="flex items-start gap-1.5 font-medium text-foreground">
        <ShieldMinus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span>
          {t("deviceEffectiveConfigTab.restriction.restrictedBy", { feature: configFeatureLabel(restriction.featureType) })}{" "}
          {policy}{" "}
          <Trans t={t} i18nKey="deviceEffectiveConfigTab.restriction.throughGroup" components={{ group: <Slot node={group} /> }} />
        </span>
      </p>
      <p className="mt-1 text-muted-foreground">{explain}</p>
      {lines.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-muted-foreground">
          {lines.map((line) => (
            <li key={line.key} data-testid={`${testId}-${line.key}`}>
              {line.label}: <span className="text-foreground">{line.value}</span>
              {line.note && <> ({line.note})</>}
            </li>
          ))}
        </ul>
      )}
      {restriction.appliesAfterAdmission && (
        <p data-testid={`${testId}-after-admission`} className="mt-1 text-muted-foreground">
          {t("deviceEffectiveConfigTab.restriction.afterAdmission")}
        </p>
      )}
      {unreadable.length > 0 && <p data-testid={`${testId}-unreadable`} className="mt-1 text-destructive">{unreadable.join(" ")}</p>}
      {isPeripheral && restriction.peripheralClasses?.length === 0 && (
        <p data-testid={`${testId}-none`} className="mt-1 text-muted-foreground">
          {t("deviceEffectiveConfigTab.restriction.peripheralNoRule")}
        </p>
      )}
    </div>
  );
}
