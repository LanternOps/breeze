import { useState, useEffect } from "react";
import { ShieldCheck } from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import { useTranslation } from "react-i18next";
import { useFeatureAvailable } from "@/lib/featureMaturity";
import { i18n } from "@/lib/i18n";
import { fetchWithAuth, useAuthStore } from "../../../stores/auth";
import { formatDateTime } from "@/lib/dateTimeFormat";
import MaturityBadge from "../../shared/MaturityBadge";
import {
  HP_CMSL_EULA_ID,
  readRecordedWarrantyHpCmslConsent,
  warrantyHpCmslCollectionEffective,
} from "@breeze/shared";

/**
 * `warranty` inline settings (#1320 alerting, #5511 W02 HP CMSL collection).
 *
 * `enabled` is EXPIRY ALERTING. `hpCmslEnabled` is DEVICE-SIDE COLLECTION.
 * They are independent switches and neither implies the other.
 *
 * State holds the HP flag FLAT even though it is stored nested, so that the
 * save payload has to rebuild `{ hpCmsl: { enabled } }` from scratch. That is
 * deliberate: the server refuses a client-supplied `hpCmsl.consent` with a
 * coded 400 and stamps its own from the authenticated session, and this tab
 * reads that consent back in order to display it. With a nested settings
 * object the read value would ride along on the next save and break every edit
 * after the first; with a flat flag there is no path on which it can.
 */
type WarrantySettings = {
  enabled: boolean;
  warnDays: number;
  criticalDays: number;
  hpCmslEnabled: boolean;
};

const defaults: WarrantySettings = {
  enabled: true,
  warnDays: 90,
  criticalDays: 30,
  hpCmslEnabled: false,
};

function readSettings(
  inlineSettings: Record<string, unknown> | null | undefined,
): Partial<WarrantySettings> {
  // No link in force: collection is off, never left over from a link that was just removed.
  if (!inlineSettings) return { hpCmslEnabled: false };
  const out: Partial<WarrantySettings> = {};
  if (typeof inlineSettings.enabled === "boolean") out.enabled = inlineSettings.enabled;
  if (typeof inlineSettings.warnDays === "number") out.warnDays = inlineSettings.warnDays;
  if (typeof inlineSettings.criticalDays === "number") out.criticalDays = inlineSettings.criticalDays;
  const hpCmsl = inlineSettings.hpCmsl as { enabled?: unknown } | null | undefined;
  out.hpCmslEnabled = !!hpCmsl && hpCmsl.enabled === true;
  return out;
}

function toInlineSettings(settings: WarrantySettings) {
  return {
    enabled: settings.enabled,
    warnDays: settings.warnDays,
    criticalDays: settings.criticalDays,
    // `consent` is deliberately absent — see the type doc above.
    hpCmsl: { enabled: settings.hpCmslEnabled },
  };
}

/**
 * Display name for the user recorded as having accepted HP's licence. The
 * consent only stores an id, and an id is never shown: the signed-in user is
 * resolved locally, anyone else through the scoped `/users/:id` lookup (which
 * answers 403/404 for a caller who may not see that user). Null while loading
 * or when no name is available, and the caller then drops the name entirely.
 * No lookup is made while the hidden HP collection feature is not available.
 */
function useAcceptorName(userId: string | undefined): string | null {
  const me = useAuthStore((s) => s.user);
  const [fetched, setFetched] = useState<{ id: string; name: string | null } | null>(null);
  const isMe = !!userId && me?.id === userId;
  // HP collection is a hidden feature: while it is not available here, no request is made on
  // its behalf and the line falls back to the date-only wording.
  const { available: hpCollectionAvailable } = useFeatureAvailable("hp_warranty_collection");

  useEffect(() => {
    if (!userId || isMe || !hpCollectionAvailable) return;
    let cancelled = false;
    (async () => {
      let name: string | null = null;
      if (!hpCollectionAvailable) return;
      try {
        const res = await fetchWithAuth(`/users/${encodeURIComponent(userId)}`);
        if (res.ok) {
          const body = (await res.json()) as { name?: unknown; email?: unknown };
          const candidate = [body.name, body.email].find((v) => typeof v === "string" && v.trim() !== "");
          name = typeof candidate === "string" ? candidate.trim() : null;
        }
      } catch {
        name = null;
      }
      if (!cancelled) setFetched({ id: userId, name });
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, isMe, hpCollectionAvailable]);

  if (!userId) return null;
  if (isMe) return me?.name?.trim() || me?.email || null;
  return fetched?.id === userId ? fetched.name : null;
}

export default function WarrantyTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
}: FeatureTabProps) {
  useTranslation("policies");
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [settings, setSettings] = useState<WarrantySettings>(() => ({
    ...defaults,
    ...readSettings(effectiveLink?.inlineSettings),
  }));
  useEffect(() => {
    const link = existingLink ?? parentLink;
    setSettings((prev) => ({ ...prev, ...readSettings(link?.inlineSettings) }));
  }, [existingLink, parentLink]);

  const update = <K extends keyof WarrantySettings>(
    key: K,
    value: WarrantySettings[K],
  ) => setSettings((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    clearError();
    const result = await save(existingLink?.id ?? null, {
      featureType: "warranty",
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings: toInlineSettings(settings),
    });
    if (result) onLinkChanged(result, "warranty");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "warranty");
  };
  const handleRevert = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "warranty");
  };

  // The acceptance shown is the one on the link being edited — or, while this
  // tab is still showing inherited state, the parent's. Both are real answers
  // to "who accepted HP's licence for the policy in force here".
  const recordedConsent = readRecordedWarrantyHpCmslConsent(effectiveLink?.inlineSettings);
  const acceptorName = useAcceptorName(recordedConsent?.acceptedByUserId);
  const consentSuperseded = !!recordedConsent && recordedConsent.eulaId !== HP_CMSL_EULA_ID;

  // Contract D5: resolution picks a WHOLE link, never a field-by-field merge.
  // A child policy that does not collect REPLACES a collecting parent and
  // revokes collection on every device it reaches. Say so before Save.
  const parentCollects = warrantyHpCmslCollectionEffective(parentLink?.inlineSettings);
  // Device-side collection is a hidden feature (hp_warranty_collection). While the server does not
  // preview it the switch is not offered, except where the link in force already collects: an operator
  // must still be able to turn it off. Keyed on the stored value, not the edited one, so the switch
  // does not vanish the moment it is flipped and the inheritance warning below still appears.
  const { available: hpCollectionAvailable } = useFeatureAvailable("hp_warranty_collection");
  const storedCollects = !!readSettings(effectiveLink?.inlineSettings).hpCmslEnabled;
  const showsHpSwitch = hpCollectionAvailable || storedCollects;
  const showsInheritanceWarning =
    showsHpSwitch && parentCollects && !settings.hpCmslEnabled;

  const meta = FEATURE_META.warranty;
  return (
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<ShieldCheck className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <div className="space-y-6">
        {/* Opt-in clarification: warranty alerting only happens when this feature is
            assigned and enabled (#1320). */}
        <p className="rounded-md border border-border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
          {i18n.t(
            "policies:configurationPolicies.featureTabs.warrantyTab.warrantyAlertingIsOptInDevicesWith",
          )}
        </p>

        {/* Enable toggle */}
        <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
          <div>
            <p className="text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.warrantyTab.enableWarrantyExpiryAlerts",
              )}
            </p>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.warrantyTab.generateAlertsWhenFixedTermDeviceWarranties",
              )}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.enabled}
            data-testid="warranty-tab-alerts-toggle"
            onClick={() => update("enabled", !settings.enabled)}
            className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.enabled ? "bg-emerald-500/80" : "bg-muted"}`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.enabled ? "translate-x-5" : "translate-x-1"}`}
            />
          </button>
        </div>

        {settings.enabled && (
          <div className="grid gap-6 sm:grid-cols-2">
            <div>
              <label className="text-sm font-medium">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.warrantyTab.warningThresholdDays",
                )}
              </label>
              <input
                type="number"
                min={1}
                max={365}
                value={settings.warnDays}
                onChange={(e) =>
                  update("warnDays", Number(e.target.value) || 90)
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.warrantyTab.warnThresholdHelp",
                )}
              </p>
            </div>

            <div>
              <label className="text-sm font-medium">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.warrantyTab.urgentThresholdDays",
                )}
              </label>
              <input
                type="number"
                min={1}
                max={365}
                value={settings.criticalDays}
                onChange={(e) =>
                  update("criticalDays", Number(e.target.value) || 30)
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.warrantyTab.urgentThresholdHelp",
                )}
              </p>
            </div>
          </div>
        )}

        {/* HP CMSL device-side collection (#5511 W02) */}
        {showsHpSwitch && (
        <div className="space-y-3 rounded-md border bg-background px-4 py-3">
          <div className="flex items-center justify-between">
            <p className="flex items-center gap-2 text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.warrantyTab.collectHpWarrantyFromTheDevice",
              )}
              <MaturityBadge feature="hp_warranty_collection" />
            </p>
            <button
              type="button"
              role="switch"
              aria-checked={settings.hpCmslEnabled}
              data-testid="warranty-tab-hp-cmsl-toggle"
              onClick={() => update("hpCmslEnabled", !settings.hpCmslEnabled)}
              className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.hpCmslEnabled ? "bg-emerald-500/80" : "bg-muted"}`}
            >
              <span
                className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.hpCmslEnabled ? "translate-x-5" : "translate-x-1"}`}
              />
            </button>
          </div>

          <p
            data-testid="warranty-tab-hp-cmsl-consent"
            className="text-xs text-muted-foreground"
          >
            {i18n.t(
              "policies:configurationPolicies.featureTabs.warrantyTab.hpCmslConsentExplainer",
            )}
          </p>

          {recordedConsent ? (
            <p
              data-testid="warranty-tab-hp-cmsl-acceptance"
              className="text-xs text-muted-foreground"
            >
              {acceptorName
                ? i18n.t(
                    "policies:configurationPolicies.featureTabs.warrantyTab.hpCmslAcceptedByOn",
                    {
                      user: acceptorName,
                      date: formatDateTime(recordedConsent.acceptedAt),
                    },
                  )
                : i18n.t(
                    "policies:configurationPolicies.featureTabs.warrantyTab.hpCmslAcceptedOn",
                    { date: formatDateTime(recordedConsent.acceptedAt) },
                  )}
            </p>
          ) : (
            <p
              data-testid="warranty-tab-hp-cmsl-no-acceptance"
              className="text-xs text-muted-foreground"
            >
              {i18n.t(
                "policies:configurationPolicies.featureTabs.warrantyTab.hpCmslNoAcceptanceRecordedYet",
              )}
            </p>
          )}

          {consentSuperseded && (
            <p
              data-testid="warranty-tab-hp-cmsl-superseded"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
            >
              {i18n.t(
                "policies:configurationPolicies.featureTabs.warrantyTab.hpCmslTermsChangedSaveAgain",
              )}
            </p>
          )}
        </div>
        )}

        {showsInheritanceWarning && (
          <p
            data-testid="warranty-tab-inheritance-warning"
            className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs"
          >
            {i18n.t(
              "policies:configurationPolicies.featureTabs.warrantyTab.hpCmslInheritanceReplacesTheWholeLink",
            )}
          </p>
        )}
      </div>
    </FeatureTabShell>
  );
}
