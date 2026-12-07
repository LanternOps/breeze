import { useState, useEffect } from "react";
import { LifeBuoy } from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import HelperBrandingFields, {
  cleanBranding,
  readBranding,
  validateBranding,
  type BrandingField,
  type BrandingValues,
} from "./HelperBrandingFields";
import HelperCustomLinks, {
  cleanCustomLinks,
  readCustomLinks,
  validateCustomLinks,
  type CustomLinkValue,
} from "./HelperCustomLinks";
type HelperSettings = {
  enabled: boolean;
  showOpenPortal: boolean;
  showDeviceInfo: boolean;
  showRequestSupport: boolean;
  portalUrl?: string;
  lifecycleMode?: "auto" | "always-on" | "on-demand";
  // Lets technicians send messages to the person at the device (#8742).
  // `allowUserReply` (#8743) lets the user answer a technician-started chat;
  // absent means on.
  endpointMessaging: { enabled: boolean; allowUserReply: boolean };
  // Runtime Helper branding (#7567): text and colours only; absent field = inherit.
  branding?: BrandingValues;
  // Assist (#13240): the assistant feature inside Assist (absent = on) and
  // the tab Assist opens on (absent or unknown = Home).
  assistantEnabled: boolean;
  firstTab: AssistFirstTab;
  // A one-time OS notice on each account's first start (#13240 W03); absent = off.
  firstRunNotice: boolean;
  // Extra links in the menu of the Assist icon (#13240 W03, #9849); absent = none.
  customLinks?: CustomLinkValue[];
};
const ASSIST_FIRST_TABS = ["home", "assistant", "requests", "computer"] as const;
type AssistFirstTab = (typeof ASSIST_FIRST_TABS)[number];
const FIRST_TAB_LABELS: Record<AssistFirstTab, () => string> = {
  home: () => i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstTabHome"),
  assistant: () => i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstTabAssistant"),
  requests: () => i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstTabRequests"),
  computer: () => i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstTabComputer"),
};
const defaults: HelperSettings = {
  endpointMessaging: { enabled: false, allowUserReply: true },
  enabled: false,
  showOpenPortal: true,
  showDeviceInfo: true,
  showRequestSupport: true,
  portalUrl: "",
  lifecycleMode: "auto",
  assistantEnabled: true,
  firstTab: "home",
  firstRunNotice: false,
};
// Inline settings as stored, minus keys that are no longer settings. A policy
// saved before #8138 may carry `showTrayIcon`; dropping it here keeps it out
// of every later save, where a pre-#8138 agent would still act on it.
function storedSettings(raw: unknown): Partial<HelperSettings> {
  const { showTrayIcon: _removed, ...rest } = (raw ?? {}) as Partial<HelperSettings> & {
    showTrayIcon?: unknown;
  };
  if (rest.endpointMessaging !== undefined) {
    rest.endpointMessaging = {
      enabled: rest.endpointMessaging?.enabled === true,
      allowUserReply: rest.endpointMessaging?.allowUserReply !== false,
    };
  }
  if (rest.branding !== undefined) rest.branding = readBranding(rest.branding);
  if (rest.assistantEnabled !== undefined) rest.assistantEnabled = rest.assistantEnabled !== false;
  if (rest.firstTab !== undefined && !ASSIST_FIRST_TABS.includes(rest.firstTab)) rest.firstTab = "home";
  if (rest.firstRunNotice !== undefined) rest.firstRunNotice = rest.firstRunNotice === true;
  if (rest.customLinks !== undefined) rest.customLinks = readCustomLinks(rest.customLinks);
  return rest;
}
export default function HelperTab({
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
  // OD-11 (#10190): a helper policy being created deploys Breeze Assist by
  // default (the API applies the same default on create). A stored link that
  // does not decide `enabled` resolves to off on the server, so it shows off.
  const [settings, setSettings] = useState<HelperSettings>(() => ({
    ...defaults,
    enabled: !effectiveLink,
    ...storedSettings(effectiveLink?.inlineSettings),
  }));
  useEffect(() => {
    const link = existingLink ?? parentLink;
    if (link) {
      // Also for a link with no settings (it decides nothing, so the server
      // resolves it as off), which may arrive after the first render.
      setSettings((prev) => ({
        ...prev,
        enabled: false,
        ...storedSettings(link.inlineSettings),
      }));
    }
  }, [existingLink, parentLink]);
  const update = <K extends keyof HelperSettings>(
    key: K,
    value: HelperSettings[K],
  ) => setSettings((prev) => ({ ...prev, [key]: value }));
  const brandingErrors = validateBranding(settings.branding ?? {});
  const brandingInvalid = Object.keys(brandingErrors).length > 0;
  // Only an own override inherits from the parent policy; an inherited view
  // already shows the parent's values as the values.
  const inheritedBranding = existingLink ? readBranding(parentLink?.inlineSettings?.branding) : {};
  const updateBranding = (field: BrandingField, value: string) =>
    setSettings((prev) => ({ ...prev, branding: { ...prev.branding, [field]: value } }));
  const customLinks = settings.customLinks ?? [];
  const linkErrors = validateCustomLinks(customLinks);
  const linksInvalid = Object.keys(linkErrors).length > 0;
  const buildPayload = (): HelperSettings | null => {
    if (brandingInvalid || linksInvalid) return null; // errors are already shown inline
    const payload: HelperSettings = { ...settings };
    const links = cleanCustomLinks(customLinks);
    if (links) payload.customLinks = links;
    else delete payload.customLinks;
    if (!payload.portalUrl) delete payload.portalUrl;
    if (payload.lifecycleMode === "auto") delete payload.lifecycleMode;
    const branding = cleanBranding(settings.branding ?? {});
    if (Object.keys(branding).length > 0) payload.branding = branding;
    else delete payload.branding;
    return payload;
  };
  const handleSave = async () => {
    clearError();
    const payload = buildPayload();
    if (!payload) return;
    const result = await save(existingLink?.id ?? null, {
      featureType: "helper",
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings: payload,
    });
    if (result) onLinkChanged(result, "helper");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id);
    if (ok) onLinkChanged(null, "helper");
  };
  const handleRevert = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id);
    if (ok) onLinkChanged(null, "helper");
  };
  const meta = FEATURE_META.helper;
  return (
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<LifeBuoy className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      configuredButInactive={!!existingLink && !settings.enabled}
      saving={saving}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <div className="space-y-6">
        {/* Deploy toggle */}
        <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
          <div>
            <p className="text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.helperTab.deployBreezeAssistToDevices",
              )}
            </p>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.helperTab.installAndRunTheBreezeAssistTray",
              )}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.enabled}
            aria-label={i18n.t(
              "policies:configurationPolicies.featureTabs.helperTab.deployBreezeAssistToDevices",
            )}
            data-testid="helper-deploy"
            onClick={() => update("enabled", !settings.enabled)}
            className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.enabled ? "bg-emerald-500/80" : "bg-muted"}`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.enabled ? "translate-x-5" : "translate-x-1"}`}
            />
          </button>
        </div>

        {/* Endpoint messaging: independent of the tray options below. */}
        <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
          <div>
            <p className="text-sm font-medium">
              {i18n.t("policies:configurationPolicies.featureTabs.helperTab.endpointMessaging")}
            </p>
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:configurationPolicies.featureTabs.helperTab.endpointMessagingHelp")}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.endpointMessaging.enabled}
            data-testid="helper-endpoint-messaging"
            onClick={() =>
              update("endpointMessaging", {
                ...settings.endpointMessaging,
                enabled: !settings.endpointMessaging.enabled,
              })
            }
            className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.endpointMessaging.enabled ? "bg-emerald-500/80" : "bg-muted"}`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.endpointMessaging.enabled ? "translate-x-5" : "translate-x-1"}`}
            />
          </button>
        </div>

        {/* Chat replies (#8743): stored beside `enabled`, settable while messaging is off. */}
        <div className={`flex items-center justify-between rounded-md border bg-background px-4 py-3 ${settings.endpointMessaging.enabled ? "" : "opacity-60"}`}>
          <div>
            <p className="text-sm font-medium">
              {i18n.t("policies:configurationPolicies.featureTabs.helperTab.allowUserReply")}
            </p>
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:configurationPolicies.featureTabs.helperTab.allowUserReplyHelp")}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.endpointMessaging.allowUserReply}
            data-testid="helper-allow-user-reply"
            onClick={() =>
              update("endpointMessaging", {
                ...settings.endpointMessaging,
                allowUserReply: !settings.endpointMessaging.allowUserReply,
              })
            }
            className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.endpointMessaging.allowUserReply ? "bg-emerald-500/80" : "bg-muted"}`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.endpointMessaging.allowUserReply ? "translate-x-5" : "translate-x-1"}`}
            />
          </button>
        </div>

        {/*
          Tray Menu Options stay visible even when deploy is off, in a disabled
          state, so the available configuration is discoverable rather than
          appearing as "nothing else to configure" (#1863).
        */}
        <div className="space-y-4">
          <div>
            <h3 className="text-sm font-semibold">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.helperTab.trayMenuOptions",
              )}
            </h3>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.helperTab.configureWhichItemsAppearInTheBreeze",
              )}
            </p>
            {!settings.enabled && (
              <p className="mt-1 text-xs italic text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.helperTab.enableDeployBreezeAssistToDevicesAbove",
                )}
              </p>
            )}
          </div>

          <div
            className={`space-y-4 ${settings.enabled ? "" : "pointer-events-none opacity-50"}`}
            aria-disabled={!settings.enabled}
          >
            {/* Open Portal */}
            <label className="flex items-center gap-3 rounded-md border bg-background px-4 py-3 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.showOpenPortal}
                disabled={!settings.enabled}
                onChange={(e) => update("showOpenPortal", e.target.checked)}
                className="h-4 w-4 rounded border-border"
              />
              <div>
                <p className="text-sm font-medium">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.openBreezePortal",
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.opensTheWebPortalInTheUser",
                  )}
                </p>
              </div>
            </label>

            {/* Device Info */}
            <label className="flex items-center gap-3 rounded-md border bg-background px-4 py-3 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.showDeviceInfo}
                disabled={!settings.enabled}
                onChange={(e) => update("showDeviceInfo", e.target.checked)}
                className="h-4 w-4 rounded border-border"
              />
              <div>
                <p className="text-sm font-medium">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.computerTabSwitch",
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.computerTabSwitchHelp",
                  )}
                </p>
              </div>
            </label>

            {/* Request Support */}
            <label className="flex items-center gap-3 rounded-md border bg-background px-4 py-3 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.showRequestSupport}
                disabled={!settings.enabled}
                onChange={(e) =>
                  update("showRequestSupport", e.target.checked)
                }
                className="h-4 w-4 rounded border-border"
              />
              <div>
                <p className="text-sm font-medium">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.requestsSwitch",
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.requestsSwitchHelp",
                  )}
                </p>
              </div>
            </label>

            {/* Assistant (#13240): the assistant feature only; Assist stays. */}
            <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
              <div>
                <p className="text-sm font-medium" id="helper-assistant-label">
                  {i18n.t("policies:configurationPolicies.featureTabs.helperTab.assistantSwitch")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {i18n.t("policies:configurationPolicies.featureTabs.helperTab.assistantSwitchHelp")}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.assistantEnabled}
                aria-labelledby="helper-assistant-label"
                disabled={!settings.enabled}
                data-testid="helper-assistant-enabled"
                onClick={() => update("assistantEnabled", !settings.assistantEnabled)}
                className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.assistantEnabled ? "bg-emerald-500/80" : "bg-muted"}`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.assistantEnabled ? "translate-x-5" : "translate-x-1"}`}
                />
              </button>
            </div>

            {/* First-run notice (#13240 W03): once per account, never opens Assist. */}
            <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
              <div>
                <p className="text-sm font-medium" id="helper-first-run-notice-label">
                  {i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstRunNotice")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstRunNoticeHelp")}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.firstRunNotice}
                aria-labelledby="helper-first-run-notice-label"
                disabled={!settings.enabled}
                data-testid="helper-first-run-notice"
                onClick={() => update("firstRunNotice", !settings.firstRunNotice)}
                className={`relative inline-flex h-6 w-11 items-center rounded-full border transition ${settings.firstRunNotice ? "bg-emerald-500/80" : "bg-muted"}`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full bg-white transition ${settings.firstRunNotice ? "translate-x-5" : "translate-x-1"}`}
                />
              </button>
            </div>

            {/* Tab that opens first (#13240): an unavailable tab opens Home. */}
            <div>
              <label htmlFor="helper-first-tab" className="text-sm font-medium">
                {i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstTab")}
              </label>
              <select
                id="helper-first-tab"
                value={settings.firstTab}
                disabled={!settings.enabled}
                onChange={(e) => update("firstTab", e.target.value as AssistFirstTab)}
                data-testid="helper-first-tab"
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
              >
                {ASSIST_FIRST_TABS.map((tab) => (
                  <option key={tab} value={tab}>
                    {FIRST_TAB_LABELS[tab]()}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                {i18n.t("policies:configurationPolicies.featureTabs.helperTab.firstTabHelp")}
              </p>
            </div>

            {/* Custom links (#9849): after Open portal in the tray menu. */}
            <HelperCustomLinks
              links={customLinks}
              errors={linkErrors}
              disabled={!settings.enabled}
              onChange={(links) => update("customLinks", links)}
            />

            {/* Portal URL */}
            <div>
              <label className="text-sm font-medium">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.helperTab.customPortalURL",
                )}
              </label>
              <input
                type="text"
                value={settings.portalUrl ?? ""}
                disabled={!settings.enabled}
                onChange={(e) => update("portalUrl", e.target.value)}
                placeholder={i18n.t(
                  "policies:configurationPolicies.featureTabs.helperTab.httpsPortalExampleComDefaultsToServer",
                )}
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.helperTab.leaveBlankToUseTheDefaultBreeze",
                )}
              </p>
            </div>

            {/* Helper lifecycle mode (RD Session Hosts) */}
            <div>
              <label className="text-sm font-medium">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.helperTab.lifecycleMode",
                )}
              </label>
              <select
                value={settings.lifecycleMode ?? "auto"}
                disabled={!settings.enabled}
                onChange={(e) =>
                  update(
                    "lifecycleMode",
                    e.target.value as HelperSettings["lifecycleMode"],
                  )
                }
                data-testid="helper-lifecycle-mode"
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
              >
                <option value="auto">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.lifecycleModeAuto",
                  )}
                </option>
                <option value="always-on">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.lifecycleModeAlwaysOn",
                  )}
                </option>
                <option value="on-demand">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.helperTab.lifecycleModeOnDemand",
                  )}
                </option>
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.helperTab.lifecycleModeHelp",
                )}
              </p>
            </div>
          </div>
        </div>

        <HelperBrandingFields
          values={settings.branding ?? {}}
          inherited={inheritedBranding}
          errors={brandingErrors}
          disabled={!settings.enabled}
          onChange={updateBranding}
        />
      </div>
    </FeatureTabShell>
  );
}
