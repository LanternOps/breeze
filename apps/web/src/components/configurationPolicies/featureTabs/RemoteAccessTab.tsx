import { useState, useEffect, type ReactNode } from "react";
import { Monitor, Network, Gauge, Plus, X, UserCheck } from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { fetchWithAuth } from "../../../stores/auth";
type RemoteAccessSettings = {
  webrtcDesktop: boolean;
  vncRelay: boolean;
  remoteTools: boolean;
  // Clipboard sync over the WebRTC desktop channel, gated per direction and
  // enforced agent-side. host→viewer is the data-egress direction (off by
  // default on hosted SaaS); viewer→host is operator-initiated paste (on by
  // default). Defaulted here to the self-hosted bidirectional behavior; the
  // API applies its own IS_HOSTED-keyed defaults when no policy is configured.
  clipboardHostToViewer: boolean;
  clipboardViewerToHost: boolean;
  // Sound of the device in a desktop session. Undefined = not set in this
  // policy: the API's baseline applies, which differs between hosted and
  // self-hosted, so it has no default here and is only saved once set.
  audioHostToViewer?: boolean;
  enableProxy: boolean;
  defaultAllowedPorts: number[];
  autoEnableProxy: boolean;
  maxConcurrentTunnels: number;
  idleTimeoutMinutes: number;
  maxSessionDurationHours: number;
  // End-user privacy & consent (normalized server-side into
  // config_policy_remote_access_settings; drives the connect notice, the
  // consent gate, the on-screen session banner, and identity redaction).
  sessionPromptMode: "off" | "notify" | "consent";
  consentUnavailableBehavior: "proceed" | "block";
  notifyOnSessionEnd: boolean;
  showActiveIndicator: boolean;
  // The person at the device can end the session from the on-screen
  // indicator (after a confirmation). Server default true.
  allowUserEndSession: boolean;
  technicianIdentityLevel: "name_email" | "name" | "generic";
};
const defaults: RemoteAccessSettings = {
  webrtcDesktop: true,
  vncRelay: false,
  remoteTools: true,
  clipboardHostToViewer: true,
  clipboardViewerToHost: true,
  enableProxy: false,
  defaultAllowedPorts: [80, 443, 8080, 8443],
  autoEnableProxy: false,
  maxConcurrentTunnels: 5,
  // Matches the API's no-policy baseline (policyBaselineDefaults.ts, #10422).
  idleTimeoutMinutes: 30,
  maxSessionDurationHours: 8,
  sessionPromptMode: "notify",
  // No answer blocks by default; proceeding is an explicit choice.
  consentUnavailableBehavior: "block",
  notifyOnSessionEnd: true,
  showActiveIndicator: true,
  allowUserEndSession: true,
  technicianIdentityLevel: "name_email",
};
const idleTimeoutOptions = [1, 2, 5, 10, 15, 30];
// Remote desktop sessions are hard-capped at 12 hours server-side and
// agent-side; "unlimited" (0) is no longer a supported value and a write above
// 12 is rejected by the policy routes. Keep the picker inside the range so the
// UI cannot offer a setting the backend will refuse.
const maxSessionOptions = [1, 2, 4, 8, 12];
const MIN_MAX_SESSION_DURATION_HOURS = 1;
const MAX_MAX_SESSION_DURATION_HOURS = 12;
/**
 * Stored policies predate the [1, 12] bound and can hold `0` ("unlimited") or
 * anything up to 168. Feeding those straight into component state renders a
 * select with no matching option AND makes an unrelated save fail write-time
 * validation on a field the operator never touched, so clamp on the way in.
 *
 * Mirrors `clampSettings` in apps/api/src/services/remoteAccessPolicy.ts:
 * non-finite, zero, or negative resolves to the 12 h cap (0 is no longer an
 * "unlimited" sentinel), anything above 12 clamps down to 12.
 */
function clampMaxSessionDurationHours(value: unknown): number {
  const truncated = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : NaN;
  if (!Number.isFinite(truncated) || truncated <= 0)
    return MAX_MAX_SESSION_DURATION_HOURS;
  return Math.min(
    Math.max(truncated, MIN_MAX_SESSION_DURATION_HOURS),
    MAX_MAX_SESSION_DURATION_HOURS,
  );
}
function ToggleRow({
  label,
  description,
  note,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  description: string;
  note?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-md border bg-background px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{label}</p>
        <p className="text-xs text-muted-foreground">{description}</p>
        {note}
      </div>
      <button
        type="button"
        onClick={() => onChange(!checked)}
        disabled={disabled}
        aria-label={label}
        aria-pressed={checked}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${disabled ? "opacity-50 cursor-not-allowed " : ""}${checked ? "bg-emerald-500/80" : "bg-muted"}`}
      >
        <span
          className={`inline-block h-5 w-5 rounded-full bg-white transition ${checked ? "translate-x-5" : "translate-x-1"}`}
        />
      </button>
    </div>
  );
}
/** A stored value the API cannot read counts as off there, so it does here. */
function storedSound(settings: unknown): boolean | undefined {
  const value = (settings as { audioHostToViewer?: unknown } | null | undefined)?.audioHostToViewer;
  return value === undefined ? undefined : value === true;
}
/** What a policy that does not set sound gets. */
async function readSoundBaseline(): Promise<boolean | "unreadable"> {
  try {
    const res = await fetchWithAuth("/configuration-policies/baseline");
    if (!res.ok) return "unreadable";
    const { features } = (await res.json()) as {
      features?: { featureType: string; inlineSettings: { audioHostToViewer?: unknown } | null }[];
    };
    const value = features?.find((f) => f.featureType === "remote_access")?.inlineSettings?.audioHostToViewer;
    return typeof value === "boolean" ? value : "unreadable";
  } catch {
    // Only the shown default depends on this; the note under the switch says so.
    return "unreadable";
  }
}
export default function RemoteAccessTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
}: FeatureTabProps) {
  useTranslation("policies");
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  // #5080: inheritance display — mirrors PamTab.tsx. `effectiveLink` seeds the
  // form from the parent's settings when this policy has no override of its
  // own; FeatureTabShell renders the form read-only (opacity + pointer-events)
  // whenever isInherited is true.
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [settings, setSettings] = useState<RemoteAccessSettings>(() => {
    const stored = effectiveLink?.inlineSettings as
      | Partial<RemoteAccessSettings>
      | undefined;
    const merged = { ...defaults, ...stored };
    if (!Array.isArray(merged.defaultAllowedPorts))
      merged.defaultAllowedPorts = [...defaults.defaultAllowedPorts];
    merged.maxSessionDurationHours = clampMaxSessionDurationHours(
      merged.maxSessionDurationHours,
    );
    merged.audioHostToViewer = storedSound(stored);
    return merged;
  });
  const [soundBaseline, setSoundBaseline] = useState<boolean | "unreadable">();
  const soundUnset = settings.audioHostToViewer === undefined;
  useEffect(() => {
    if (!soundUnset) return;
    let current = true;
    void readSoundBaseline().then((value) => {
      if (current) setSoundBaseline(value);
    });
    return () => {
      current = false;
    };
  }, [soundUnset]);
  const [newPort, setNewPort] = useState("");
  useEffect(() => {
    const link = existingLink ?? parentLink;
    if (link?.inlineSettings) {
      setSettings((prev) => {
        const merged = {
          ...prev,
          ...(link.inlineSettings as Partial<RemoteAccessSettings>),
        };
        if (!Array.isArray(merged.defaultAllowedPorts))
          merged.defaultAllowedPorts = [...defaults.defaultAllowedPorts];
        merged.maxSessionDurationHours = clampMaxSessionDurationHours(
          merged.maxSessionDurationHours,
        );
        merged.audioHostToViewer = storedSound(link.inlineSettings);
        return merged;
      });
    }
  }, [existingLink, parentLink]);
  const meta = FEATURE_META.remote_access;
  const update = <K extends keyof RemoteAccessSettings>(
    key: K,
    value: RemoteAccessSettings[K],
  ) => setSettings((prev) => ({ ...prev, [key]: value }));
  const handleAddPort = () => {
    const port = parseInt(newPort.trim(), 10);
    if (
      isNaN(port) ||
      port < 1 ||
      port > 65535 ||
      settings.defaultAllowedPorts.includes(port)
    )
      return;
    update("defaultAllowedPorts", [...settings.defaultAllowedPorts, port]);
    setNewPort("");
  };
  const handleRemovePort = (port: number) =>
    update(
      "defaultAllowedPorts",
      settings.defaultAllowedPorts.filter((p) => p !== port),
    );
  const handleSave = async () => {
    clearError();
    // Editing a saved policy sends the no-answer behaviour only when it was
    // changed here; the API keeps the stored value otherwise, and a stored
    // value nobody chose stays recorded as such.
    const storedNoAnswer = (existingLink?.inlineSettings as Partial<RemoteAccessSettings> | undefined)
      ?.consentUnavailableBehavior;
    // Sound that is not set in this policy stays out of what is saved.
    const { audioHostToViewer, ...withoutSound } = settings;
    const toSave = audioHostToViewer === undefined ? withoutSound : settings;
    const { consentUnavailableBehavior, ...rest } = toSave;
    const inlineSettings =
      existingLink && storedNoAnswer !== undefined && consentUnavailableBehavior === storedNoAnswer
        ? rest
        : toSave;
    const result = await save(existingLink?.id ?? null, {
      featureType: "remote_access",
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings,
    });
    if (result) onLinkChanged(result, "remote_access");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "remote_access");
  };
  // Revert = delete the child's own override link, falling back to the
  // parent's (spec "Semantics"). Reported via onLinkChanged like every other
  // remove path, so the detail page's own featureLinks state doesn't go stale.
  const handleRevert = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "remote_access");
  };
  return (
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<Monitor className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Desktop Access */}
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.desktopAccess",
              )}
            </h3>
          </div>
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.remoteDesktop",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.allowTheBreezeViewerToConnectTo",
            )}
            checked={settings.webrtcDesktop}
            onChange={(v) => update("webrtcDesktop", v)}
          />
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.vNCRelayMacOS",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.allowBrowserBasedVNCConnectionsToReach",
            )}
            checked={settings.vncRelay}
            onChange={(v) => update("vncRelay", v)}
          />
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.remoteSystemTools",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.allowRemoteProcessManagerServicesRegistryTerminal",
            )}
            checked={settings.remoteTools}
            onChange={(v) => update("remoteTools", v)}
          />
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.clipboardRemoteViewerCopyFromRemote",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.streamTheRemoteMachineSClipboardTo",
            )}
            checked={settings.clipboardHostToViewer}
            onChange={(v) => update("clipboardHostToViewer", v)}
          />
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.clipboardViewerRemotePasteToRemote",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.allowTheOperatorToPasteTheirLocal",
            )}
            checked={settings.clipboardViewerToHost}
            onChange={(v) => update("clipboardViewerToHost", v)}
          />
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.soundFromDevice",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.soundFromDeviceHelp",
            )}
            note={
              soundUnset && (
                <p
                  data-testid="remote-access-sound-default-note"
                  className="mt-1 text-xs text-muted-foreground"
                >
                  {soundBaseline === "unreadable"
                    ? i18n.t(
                        "policies:configurationPolicies.featureTabs.remoteAccessTab.soundFromDeviceNotSetUnreadable",
                      )
                    : i18n.t(
                        "policies:configurationPolicies.featureTabs.remoteAccessTab.soundFromDeviceNotSet",
                      )}
                </p>
              )
            }
            checked={settings.audioHostToViewer ?? soundBaseline === true}
            onChange={(v) => update("audioHostToViewer", v)}
          />
        </div>

        {/* Limits */}
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Gauge className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.limits",
              )}
            </h3>
          </div>
          <div className="rounded-md border bg-background px-4 py-3">
            <label className="text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.maxConcurrentTunnelsPerAgent",
              )}
            </label>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.numberOfSimultaneousTunnelConnectionsAllowed1",
              )}
            </p>
            <input
              type="number"
              min={1}
              max={20}
              value={settings.maxConcurrentTunnels}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                if (!isNaN(v) && v >= 1 && v <= 20)
                  update("maxConcurrentTunnels", v);
              }}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <div className="rounded-md border bg-background px-4 py-3">
            <label className="text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.idleTimeoutMinutes",
              )}
            </label>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.disconnectAfterThisManyMinutesOfInactivity",
              )}
            </p>
            <select
              value={settings.idleTimeoutMinutes}
              onChange={(e) =>
                update("idleTimeoutMinutes", parseInt(e.target.value, 10))
              }
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              {idleTimeoutOptions.map((o) => (
                <option key={o} value={o}>
                  {o}{" "}
                  {o === 1
                    ? i18n.t(
                        "policies:configurationPolicies.featureTabs.remoteAccessTab.minute",
                      )
                    : i18n.t(
                        "policies:configurationPolicies.featureTabs.remoteAccessTab.minutes",
                      )}
                </option>
              ))}
            </select>
          </div>
          <div className="rounded-md border bg-background px-4 py-3">
            <label className="text-sm font-medium">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.maxSessionDurationHours",
              )}
            </label>
            <p className="text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.forceDisconnectAfterThisDurationRegardlessOf",
              )}
            </p>
            <select
              value={settings.maxSessionDurationHours}
              onChange={(e) =>
                update("maxSessionDurationHours", parseInt(e.target.value, 10))
              }
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              {maxSessionOptions.map((o) => (
                <option key={o} value={o}>
                  {o}{" "}
                  {o === 1
                    ? i18n.t(
                        "policies:configurationPolicies.featureTabs.remoteAccessTab.hour",
                      )
                    : i18n.t(
                        "policies:configurationPolicies.featureTabs.remoteAccessTab.hours",
                      )}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Network Proxy */}
      <div className="mt-6">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.networkProxy",
            )}
          </h3>
        </div>
        <div className="mt-3 space-y-3">
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.enableProxyThroughManagedDevices",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.allowTunnelingNetworkTrafficThroughEnrolledAgents",
            )}
            checked={settings.enableProxy}
            onChange={(v) => update("enableProxy", v)}
          />
          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.autoEnableProxyForDiscoveredDevices",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.automaticallyEnableProxyCapabilityWhenNewDevices",
            )}
            checked={settings.autoEnableProxy}
            onChange={(v) => update("autoEnableProxy", v)}
          />
        </div>

        {/* Allowed Ports */}
        <div className="mt-4">
          <h4 className="text-sm font-medium">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.defaultAllowedPorts",
            )}
          </h4>
          <p className="text-xs text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.remoteAccessTab.portsPermittedForProxyTunnelingEnterA",
            )}
          </p>
          <div className="mt-3 flex gap-2">
            <input
              value={newPort}
              onChange={(e) => setNewPort(e.target.value)}
              onKeyDown={(e) =>
                e.key === "Enter" && (e.preventDefault(), handleAddPort())
              }
              placeholder={i18n.t(
                "policies:configurationPolicies.featureTabs.remoteAccessTab.addPort",
              )}
              type="number"
              min={1}
              max={65535}
              className="h-10 w-32 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
            <button
              type="button"
              onClick={handleAddPort}
              className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
            >
              <Plus className="h-4 w-4" />
              {i18n.t("common:actions.add")}
            </button>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {settings.defaultAllowedPorts.map((port) => (
              <span
                key={port}
                className="inline-flex items-center gap-1 rounded-full border bg-muted/30 px-3 py-1.5 text-sm font-medium"
              >
                {port}
                <button
                  type="button"
                  onClick={() => handleRemovePort(port)}
                  className="ml-1 rounded-full p-0.5 hover:bg-muted"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* End-user privacy & consent */}
      <div className="mt-6">
        <div className="flex items-center gap-2">
          <UserCheck className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">
            {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.privacyConsent")}
          </h3>
        </div>
        <div className="mt-3 space-y-3">
          <div className="rounded-md border bg-background px-4 py-3">
            <label className="text-sm font-medium">
              {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.sessionPrompt")}
            </label>
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.sessionPromptHelp")}
            </p>
            <select
              value={settings.sessionPromptMode}
              onChange={(e) =>
                update(
                  "sessionPromptMode",
                  e.target.value as RemoteAccessSettings["sessionPromptMode"],
                )
              }
              data-testid="remote-access-session-prompt-mode"
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="off">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.promptOff")}
              </option>
              <option value="notify">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.promptNotify")}
              </option>
              <option value="consent">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.promptConsent")}
              </option>
            </select>
          </div>
          {settings.sessionPromptMode === "consent" && (
            <div className="rounded-md border bg-background px-4 py-3">
              <label className="text-sm font-medium">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.consentUnavailable")}
              </label>
              <p
                className="text-xs text-muted-foreground"
                data-testid="remote-access-consent-unavailable-help"
              >
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.consentUnavailableHelp")}
              </p>
              <select
                value={settings.consentUnavailableBehavior}
                onChange={(e) =>
                  update(
                    "consentUnavailableBehavior",
                    e.target.value as RemoteAccessSettings["consentUnavailableBehavior"],
                  )
                }
                data-testid="remote-access-consent-unavailable"
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
              >
                <option value="proceed">
                  {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.unavailableProceed")}
                </option>
                <option value="block">
                  {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.unavailableBlock")}
                </option>
              </select>
              <p
                className="mt-2 text-xs text-muted-foreground"
                data-testid="remote-access-consent-vnc-note"
              >
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.consentVncNote")}
              </p>
            </div>
          )}
          <ToggleRow
            label={i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.showIndicator")}
            description={i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.showIndicatorHelp")}
            checked={settings.showActiveIndicator}
            onChange={(v) => update("showActiveIndicator", v)}
          />
          <ToggleRow
            label={i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.allowUserEnd")}
            description={
              settings.showActiveIndicator
                ? i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.allowUserEndHelp")
                : i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.allowUserEndNeedsIndicator")
            }
            checked={settings.allowUserEndSession && settings.showActiveIndicator}
            disabled={!settings.showActiveIndicator}
            onChange={(v) => update("allowUserEndSession", v)}
          />
          <ToggleRow
            label={i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.notifyOnEnd")}
            description={i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.notifyOnEndHelp")}
            checked={settings.notifyOnSessionEnd}
            onChange={(v) => update("notifyOnSessionEnd", v)}
          />
          <div className="rounded-md border bg-background px-4 py-3">
            <label className="text-sm font-medium">
              {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.identityLevel")}
            </label>
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.identityLevelHelp")}
            </p>
            <select
              value={settings.technicianIdentityLevel}
              onChange={(e) =>
                update(
                  "technicianIdentityLevel",
                  e.target.value as RemoteAccessSettings["technicianIdentityLevel"],
                )
              }
              data-testid="remote-access-identity-level"
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="name_email">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.identityNameEmail")}
              </option>
              <option value="name">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.identityName")}
              </option>
              <option value="generic">
                {i18n.t("policies:configurationPolicies.featureTabs.remoteAccessTab.identityGeneric")}
              </option>
            </select>
          </div>
        </div>
      </div>
    </FeatureTabShell>
  );
}
