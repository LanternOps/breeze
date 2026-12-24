import { useState, useEffect } from "react";
import { KeyRound } from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { hasPermission } from "@/lib/permissions";
import { useAuthStore } from "../../../stores/auth";
import { FeatureReadOnlyContext, useFeatureReadOnly } from "./featureEditing";
type PamSettings = {
  uacInterceptionEnabled: boolean;
};
// Default OFF (opt-in) — matches agent behavior when no policy assigns this
// feature: a device with no 'pam' policy does not capture UAC prompts.
const defaults: PamSettings = {
  uacInterceptionEnabled: false,
};
export default function PamTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
}: FeatureTabProps) {
  useTranslation("policies");
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  // These settings decide elevation capture on every device the policy
  // reaches; the API takes them only from a user with pam.manage_policy. For
  // anyone else the tab is read-only (the policy's other tabs save their own
  // links as before). An unknown permission list is left to the server, as
  // the page's own devices.write rule does (page/viewerAccess.ts).
  const permissions = useAuthStore((s) => s.user?.permissions);
  const lacksManagePolicy = Array.isArray(permissions) && !hasPermission(permissions, "pam", "manage_policy");
  const readOnly = useFeatureReadOnly() || lacksManagePolicy;
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [settings, setSettings] = useState<PamSettings>(() => ({
    ...defaults,
    ...(effectiveLink?.inlineSettings as Partial<PamSettings> | undefined),
  }));
  useEffect(() => {
    const link = existingLink ?? parentLink;
    if (link?.inlineSettings) {
      setSettings((prev) => ({
        ...prev,
        ...(link.inlineSettings as Partial<PamSettings>),
      }));
    }
  }, [existingLink, parentLink]);
  const handleSave = async () => {
    clearError();
    const result = await save(existingLink?.id ?? null, {
      featureType: "pam",
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings: { ...settings },
    });
    if (result) onLinkChanged(result, "pam");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "pam");
  };
  const handleRevert = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "pam");
  };
  const meta = FEATURE_META.pam;
  return (
    <FeatureReadOnlyContext.Provider value={readOnly}>
    <FeatureTabShell
      featureType="pam"
      title={meta.label}
      description={meta.description}
      icon={<KeyRound className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <div className="space-y-6">
        {lacksManagePolicy && (
          <p data-testid="pam-tab-manage-policy-notice" className="text-xs text-muted-foreground">
            {i18n.t("policies:configurationPolicies.featureTabs.pamTab.requiresManagePolicy")}
          </p>
        )}
        {/* UAC interception toggle */}
        <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
          <div>
            <p className="text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.pamTab.captureWindowsUACElevationPrompts",
              )}
            </p>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.pamTab.theAgentObservesUACConsentPromptsAnd",
              )}
            </p>
          </div>
          <button
            type="button"
            data-testid="pam-tab-capture-toggle"
            disabled={readOnly}
            onClick={() =>
              setSettings((prev) => ({
                ...prev,
                uacInterceptionEnabled: !prev.uacInterceptionEnabled,
              }))
            }
            className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.uacInterceptionEnabled ? "bg-emerald-500/80" : "bg-muted"}`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.uacInterceptionEnabled ? "translate-x-5" : "translate-x-1"}`}
            />
          </button>
        </div>

        {/* Pointer to the PAM control plane */}
        <div className="rounded-md border bg-muted/40 px-4 py-3">
          <p className="text-sm font-medium">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.pamTab.approvalRulesLiveInThePAMConsole",
            )}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.pamTab.thisPolicyOnlyControlsWhetherDevicesCapture",
            )}{" "}
            <a
              href="/pam"
              className="underline underline-offset-2 hover:text-foreground"
            >
              {i18n.t(
                "policies:configurationPolicies.featureTabs.pamTab.privilegedAccessConsole",
              )}
            </a>
            .
          </p>
        </div>
      </div>
    </FeatureTabShell>
    </FeatureReadOnlyContext.Provider>
  );
}
