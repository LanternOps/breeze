import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ShieldMinus } from "lucide-react";
import "../../lib/i18n";
import { configFeatureLabel } from "../configurationPolicies/configPolicyLabels";

/** GET /configuration-policies/effective/:deviceId → restrictions (one entry per restricted feature). */
export type AppliedRestriction = {
  featureType: "remote_access" | "containment";
  sourcePolicyId: string;
  sourcePolicyName: string;
  sourceLevel: string;
  sourceTargetId: string;
  sourceTargetName: string | null;
  /** What the device gets: the stricter of the winner (or the defaults) and the restriction. */
  appliedSettings: Record<string, unknown>;
};

const REMOTE_ACCESS_TOGGLES = [
  "webrtcDesktop",
  "vncRelay",
  "remoteTools",
  "enableProxy",
  "autoEnableProxy",
  "clipboardHostToViewer",
  "clipboardViewerToHost",
] as const;

const PROMPT_TOGGLES = ["notifyOnSessionEnd", "showActiveIndicator", "allowUserEndSession"] as const;

type Line = { key: string; label: string; value: string };

/**
 * A remote-access or containment policy that reaches the device through a
 * group matching on details the device reports applies only as a
 * restriction. Names the restricting policy and the group, and lists the
 * settings the device actually gets (computed by the API with the functions
 * enforcement uses).
 */
export default function EffectiveRestrictionNotice({
  restriction,
  policy,
}: {
  restriction: AppliedRestriction;
  /** The restricting policy's name, linked when the viewer can open it. */
  policy: ReactNode;
}) {
  const { t } = useTranslation("devices");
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
  return (
    <div data-testid={testId} role="note" className="mt-3 rounded-md border bg-muted/30 px-3 py-2 text-xs">
      <p className="flex items-start gap-1.5 font-medium text-foreground">
        <ShieldMinus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span>
          {t("deviceEffectiveConfigTab.restriction.restrictedBy", { feature: configFeatureLabel(restriction.featureType) })}{" "}
          {policy}{" "}
          {t("deviceEffectiveConfigTab.restriction.throughGroup", { group: restriction.sourceTargetName ?? restriction.sourceTargetId })}
        </span>
      </p>
      <p className="mt-1 text-muted-foreground">{t("deviceEffectiveConfigTab.restriction.explain")}</p>
      {unreadable.length > 0 && <p data-testid={`${testId}-unreadable`} className="mt-1 text-destructive">{unreadable.join(" ")}</p>}
      {lines.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-muted-foreground">
          {lines.map((line) => (
            <li key={line.key} data-testid={`${testId}-${line.key}`}>
              {line.label}: <span className="text-foreground">{line.value}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
