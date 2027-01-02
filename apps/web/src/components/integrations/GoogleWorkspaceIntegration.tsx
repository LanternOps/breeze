import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Save,
  Unplug,
  Users,
} from "lucide-react";
import { GOOGLE_DWD_SCOPES_CSV } from "@breeze/shared";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import PermissionFieldset, { useMayChange } from "../settings/PermissionFieldset";
import { ErrorState } from "../shared/states/ErrorState";
import { LoadingState } from "../shared/states/LoadingState";
import { StateRegion } from "../shared/states/StateRegion";
import SiteLimitNotice from "../shared/SiteLimitNotice";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { IntegrationPanelHeader } from "./IntegrationPanelHeader";
import { CHIP_TONE } from "../shared/chipTones";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import MaturityBadge from "../shared/MaturityBadge";
import { OrgRequiredGate } from "../shared/OrgRequiredGate";
import { useUnsavedForm } from "../settings/unsavedForms";

type Connection = {
  connected: boolean;
  customerDomain?: string;
  adminEmail?: string;
  serviceAccountEmail?: string;
  status?: string;
  lastVerifiedAt?: string | null;
  lastProbeStatus?: "ok" | "failed" | "unavailable" | null;
  lastProbeError?: string | null;
  lastProbeAt?: string | null;
};

type SaveState = {
  status: "idle" | "saving" | "saved" | "error";
  message?: string;
};

/** A Workspace belongs to one organization, so nothing is read or offered without one. */
export default function GoogleWorkspaceIntegration() {
  const { t } = useTranslation("integrations");
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  return (
    <OrgRequiredGate description={t("googleWorkspaceIntegration.chooseOrganization")}>
      <StateRegion key={currentOrgId ?? "none"} label={t("googleWorkspaceIntegration.googleWorkspace")}>
        <GoogleWorkspaceCard orgId={currentOrgId} />
      </StateRegion>
    </OrgRequiredGate>
  );
}

/** `orgId`: the organization the card was mounted for; every request names it. */
function GoogleWorkspaceCard({ orgId }: { orgId: string | null }) {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write");
  // The connection holds for the whole organization: with a limit to some sites there is no form, only its state.
  const siteLimited = useSiteLimit() === "limited" && mayChange;
  const orgScope = useMemo(() => (orgId ? { orgIdOverride: orgId } : {}), [orgId]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState(false);
  const [connection, setConnection] = useState<Connection | null>(null);

  const [customerDomain, setCustomerDomain] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [serviceAccountKey, setServiceAccountKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  // What the form was filled with or last saved as: only a difference from it is unsaved text.
  const [kept, setKept] = useState({ customerDomain: "", adminEmail: "" });
  const typed = useRef({ customerDomain, adminEmail, serviceAccountKey });
  typed.current = { customerDomain, adminEmail, serviceAccountKey };
  // What the last save sent, until a read has filled the form after it.
  const sent = useRef<typeof typed.current | null>(null);
  /** With `since`, what is no longer as it was sent then was typed in the meantime, and stays. */
  const fillForm = (from: Pick<Connection, "customerDomain" | "adminEmail"> | null, since: typeof sent.current = null) => {
    sent.current = null;
    const filled = { customerDomain: from?.customerDomain ?? "", adminEmail: from?.adminEmail ?? "" };
    setKept(filled);
    if (!since || typed.current.customerDomain === since.customerDomain) setCustomerDomain(filled.customerDomain);
    if (!since || typed.current.adminEmail === since.adminEmail) setAdminEmail(filled.adminEmail);
    // The save itself has emptied this one.
    if (since) return;
    setServiceAccountKey("");
    setShowKey(false);
  };
  useUnsavedForm(customerDomain !== kept.customerDomain || adminEmail !== kept.adminEmail || serviceAccountKey !== "");

  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>({ status: "idle" });

  const isConnected = !!connection?.connected;
  // What was typed before the limit was known is gone, the key first of all.
  useCloseWhenSiteLimited(siteLimited, !loading, () => {
    fillForm(connection);
    setConfirmingDisconnect(false);
    setSaveState({ status: "idle" });
  });
  const needsAttention = isConnected && connection?.lastProbeStatus === "failed";
  // The stored key belongs to the domain and admin it was entered for: with
  // either one edited it has to be pasted again (the server refuses otherwise).
  const same = (value: string, stored?: string | null) =>
    value.trim().toLowerCase() === (stored ?? "").trim().toLowerCase();
  const keepsStoredKey =
    isConnected && same(customerDomain, connection?.customerDomain) && same(adminEmail, connection?.adminEmail);
  const canSave =
    customerDomain.trim().length > 0 &&
    adminEmail.trim().length > 0 &&
    (serviceAccountKey.trim().length > 0 || keepsStoredKey);

  const fetchConnection = useCallback(async () => {
    const since = sent.current;
    try {
      const res = await fetchWithAuth("/google/connection", orgScope);
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        const errorText = String((json as Record<string, unknown>).error ?? "");
        // A disabled feature flag (GOOGLE_WORKSPACE_ENABLED off) darks the whole
        // /google route group with a 404 "...is not enabled" body. That is a
        // normal state, not a failure — render a calm empty state, not a red error.
        if (res.status === 404 && /not enabled/i.test(errorText)) {
          setNotEnabled(true);
          return;
        }
        setLoadError(
          t("googleWorkspaceIntegration.loadConnectionFailedStatus", {
            status: res.status,
            reason: String((json as Record<string, unknown>).error ?? res.statusText),
          }),
        );
        return;
      }
      const data = (await res.json()) as Connection;
      setConnection(data);
      setLoadError(null);
      // A save that began after this read has a read of its own.
      if (data.connected && sent.current === since) fillForm(data, since);
    } catch (err) {
      setLoadError(
        t("googleWorkspaceIntegration.loadConnectionFailed", {
          reason: err instanceof Error ? err.message : t("googleWorkspaceIntegration.networkError"),
        }),
      );
    }
  }, [orgScope]);

  const load = useCallback(async () => {
    setLoading(true);
    await fetchConnection();
    setLoading(false);
  }, [fetchConnection]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    setSaveState({ status: "saving" });
    sent.current = { customerDomain, adminEmail, serviceAccountKey };
    try {
      const res = await fetchWithAuth("/google/connection", {
        ...orgScope,
        method: "POST",
        body: JSON.stringify({
          customerDomain: customerDomain.trim(),
          adminEmail: adminEmail.trim(),
          // Left out when blank: the server then keeps the stored key.
          ...(serviceAccountKey.trim() ? { serviceAccountKey: serviceAccountKey.trim() } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const hint = (json as Record<string, unknown>).hint;
        setSaveState({
          status: "error",
          message: `${(json as Record<string, unknown>).error ?? t("googleWorkspaceIntegration.failedToSave")}${hint ? ` — ${hint}` : ""}`,
        });
        return;
      }
      setSaveState({
        status: "saved",
        message: t("googleWorkspaceIntegration.connectionVerifiedAndSaved"),
      });
      setKept({ customerDomain, adminEmail });
      if (typed.current.serviceAccountKey === serviceAccountKey) {
        setServiceAccountKey("");
        setShowKey(false);
      }
      await fetchConnection();
    } catch (err) {
      setSaveState({
        status: "error",
        message:
          err instanceof Error
            ? err.message
            : t("googleWorkspaceIntegration.networkError"),
      });
    }
  };

  const handleDisconnect = async () => {
    setSaveState({ status: "saving" });
    try {
      const res = await fetchWithAuth("/google/connection", {
        ...orgScope,
        method: "DELETE",
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        const err = (json as Record<string, unknown>).error;
        setSaveState({
          status: "error",
          message:
            typeof err === "string"
              ? err
              : t("googleWorkspaceIntegration.failedToDisconnect"),
        });
        return;
      }
      setSaveState({ status: "idle" });
      setConnection({ connected: false });
      fillForm(null);
    } catch (err) {
      setSaveState({
        status: "error",
        message:
          err instanceof Error
            ? err.message
            : t("googleWorkspaceIntegration.networkError"),
      });
    }
  };

  if (loading) {
    return <LoadingState layout="block" testId="google-workspace-loading" />;
  }

  if (notEnabled) {
    return (
      <div className="space-y-6">
        <IntegrationPanelHeader
          icon={<Users className="h-4 w-4" />}
          title={t("googleWorkspaceIntegration.googleWorkspace")}
          description={t(
            "googleWorkspaceIntegration.connectAWorkspaceDomainSoTheAIAssistant",
          )}
        />
        <div
          className="rounded-lg border bg-card p-6 text-sm text-muted-foreground"
          data-testid="google-workspace-not-enabled"
        >
          <p className="font-medium text-foreground">
            {t(
              "googleWorkspaceIntegration.googleWorkspaceIntegrationIsNotEnabledOnThis",
            )}
          </p>
          <p className="mt-1">
            {t("googleWorkspaceIntegration.anAdministratorEnablesItBySetting")}{" "}
            <code className="rounded bg-muted px-1">
              GOOGLE_WORKSPACE_ENABLED
            </code>{" "}
            {t(
              "googleWorkspaceIntegration.onTheAPIServerThenReloadingThisPage",
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <IntegrationPanelHeader
        icon={<Users className="h-4 w-4" />}
        title={t("googleWorkspaceIntegration.googleWorkspace")}
        description={t(
          "googleWorkspaceIntegration.connectAWorkspaceDomainSoTheAIAssistant2",
        )}
        actions={
          loadError ? undefined : needsAttention ? (
            <span
              data-testid="google-workspace-needs-attention"
              className="inline-flex items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive/10 px-3 py-1 text-xs text-destructive"
            >
              <AlertTriangle className="h-3.5 w-3.5" /> {t("googleWorkspaceIntegration.needsAttention")}
            </span>
          ) : isConnected ? (
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.success}`}>
              <CheckCircle2 className="h-3.5 w-3.5" /> {t("common:states.active")}
            </span>
          ) : (
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
              <Unplug className="h-3.5 w-3.5" /> {t("connectionCard.notConnected")}
            </span>
          )
        }
      />

      {/* Without a successful read there is no form: a connection may be stored
          behind the failure. */}
      {loadError ? (
        <ErrorState
          title={t("googleWorkspaceIntegration.loadFailed")}
          message={loadError}
          onRetry={() => void load()}
          testId="google-workspace-load-error"
        />
      ) : (
      <>
      {needsAttention && (
        <div
          role="alert"
          data-testid="google-workspace-probe-failed"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <p>
            {connection?.lastProbeAt
              ? t("googleWorkspaceIntegration.checkFailedAt", { time: formatDateTime(connection.lastProbeAt) })
              : t("googleWorkspaceIntegration.checkFailed")}
          </p>
          {connection?.lastProbeError && <p className="mt-1 break-words">{connection.lastProbeError}</p>}
        </div>
      )}

      {/* Connection card */}
      <div className="rounded-xl border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">
          {t("googleWorkspaceIntegration.connection")}
          <MaturityBadge feature="google_workspace" className="ml-2 align-middle" />
        </h2>
        {/* The answer to what was sent just before the limit was known. */}
        {siteLimited && saveState.status === "error" && <p role="alert" className="mt-2 text-sm text-destructive">{saveState.message}</p>}
        {siteLimited ? <div className="mt-2"><SiteLimitNotice about="googleWorkspace" /></div> : <>
        <p className="mb-4 text-sm text-muted-foreground">
          {t("googleWorkspaceIntegration.pasteTheServiceAccountJSONKeyAndThe")}
          {!isConnected && ` ${t("googleWorkspaceIntegration.savingRequiresMfa")}`}
        </p>

        <details className="mb-4 rounded-md border bg-muted/40 p-3 text-sm">
          <summary className="cursor-pointer font-medium">
            {t("googleWorkspaceIntegration.howToGetTheServiceAccountJSONAnd")}
          </summary>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-muted-foreground">
            <li>
              {t("googleWorkspaceIntegration.inThe")}
              <span className="font-medium text-foreground">
                {t("googleWorkspaceIntegration.googleCloudConsole")}
              </span>
              {t("googleWorkspaceIntegration.open")}{" "}
              <span className="font-medium text-foreground">
                {t("googleWorkspaceIntegration.iamAndAdminServiceAccounts")}
              </span>{" "}
              {t(
                "googleWorkspaceIntegration.andCreateOneOrPickAnExistingService",
              )}
            </li>
            <li>
              {t("googleWorkspaceIntegration.openTheServiceAccountGoToThe")}
              <span className="font-medium text-foreground">
                {t("googleWorkspaceIntegration.keys")}
              </span>{" "}
              {t("googleWorkspaceIntegration.tab")}{" "}
              <span className="font-medium text-foreground">
                {t("googleWorkspaceIntegration.addKeyCreateNewKeyJSONCreate")}
              </span>
              {t(
                "googleWorkspaceIntegration.theJSONDownloadsOnceThatFileIsWhat",
              )}{" "}
              <span className="font-medium text-foreground">
                {t("googleWorkspaceIntegration.clientID")}
              </span>{" "}
              {t("googleWorkspaceIntegration.itsNumericUniqueID")}
            </li>
            <li>
              {t("googleWorkspaceIntegration.enableTheAPIsTheToolsUseInThat")}{" "}
              <span className="font-medium text-foreground">
                {t(
                  "googleWorkspaceIntegration.adminSDKGmailCalendarEnterpriseLicenseManager",
                )}
              </span>
              .
            </li>
            <li>
              {t("googleWorkspaceIntegration.inThe")}
              <span className="font-medium text-foreground">
                {t("googleWorkspaceIntegration.googleAdminConsole")}
              </span>
              {t("googleWorkspaceIntegration.goTo")}{" "}
              <span className="font-medium text-foreground">
                {t(
                  "googleWorkspaceIntegration.securityAccessAndDataControlAPIControlsManage",
                )}
              </span>
              {t(
                "googleWorkspaceIntegration.pasteTheServiceAccountsClientIDAndIn",
              )}
            </li>
          </ol>
          <p className="mt-3 font-medium text-foreground">
            {t("googleWorkspaceIntegration.oauthScopesToAuthorize")}
          </p>
          <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-2 chart-legend-xs leading-relaxed text-muted-foreground">
            {GOOGLE_DWD_SCOPES_CSV}
          </pre>
        </details>

        <PermissionFieldset allowed={mayChange}>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">
              {t("googleWorkspaceIntegration.primaryDomain")}
            </label>
            <input
              type="text"
              value={customerDomain}
              onChange={(e) => setCustomerDomain(e.target.value)}
              placeholder="example.com"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
            />
          </div>

          <div>
            <label className="mb-1 block text-sm font-medium">
              {t("googleWorkspaceIntegration.superAdminEmailImpersonated")}
            </label>
            <input
              type="email"
              value={adminEmail}
              onChange={(e) => setAdminEmail(e.target.value)}
              placeholder={t("googleWorkspaceIntegration.adminExampleCom")}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
            />
          </div>

          <div className="md:col-span-2">
            <label className="mb-1 block text-sm font-medium">
              {t("googleWorkspaceIntegration.serviceAccountJSONKey")}
              {isConnected && (
                <span
                  className="ml-1 text-xs text-muted-foreground"
                  data-testid={keepsStoredKey ? undefined : "google-key-required"}
                >
                  {keepsStoredKey
                    ? t("googleWorkspaceIntegration.leaveBlankToKeepTheStoredKey")
                    : t("googleWorkspaceIntegration.pasteTheKeyAgain")}
                </span>
              )}
            </label>
            <div className="relative">
              <textarea
                value={serviceAccountKey}
                onChange={(e) => setServiceAccountKey(e.target.value)}
                rows={showKey ? 10 : 3}
                placeholder={
                  keepsStoredKey
                    ? t("googleWorkspaceIntegration.storedKeyPlaceholder")
                    : t("googleWorkspaceIntegration.pasteKeyPlaceholder")
                }
                className={`w-full rounded-md border bg-background px-3 py-2 pr-10! text-sm outline-hidden focus:ring-2 focus:ring-primary/30 pointer-coarse:pr-11! ${showKey || !serviceAccountKey ? "" : "blur-[3px] focus:blur-0"}`}
              />
              <button
                type="button"
                onClick={() => setShowKey(!showKey)}
                className="absolute right-0.5 top-0.5 inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:right-0 pointer-coarse:top-0 pointer-coarse:h-11 pointer-coarse:w-11"
                aria-label={
                  showKey
                    ? t("googleWorkspaceIntegration.hideKey")
                    : t("googleWorkspaceIntegration.showKey")
                }
              >
                {showKey ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
        </div>

        <div className="mt-4 flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={!canSave || saveState.status === "saving"}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saveState.status === "saving" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            {isConnected
              ? t("googleWorkspaceIntegration.updateConnection")
              : t("googleWorkspaceIntegration.saveAndVerify")}
          </button>
          {isConnected && (
            <button
              type="button"
              onClick={() => setConfirmingDisconnect(true)}
              disabled={saveState.status === "saving"}
              className="inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              <Unplug className="h-4 w-4" />{" "}
              {t("googleWorkspaceIntegration.disconnect")}
            </button>
          )}
          {saveState.status === "saved" && (
            <span className="text-sm text-success-ink">
              {saveState.message}
            </span>
          )}
          {saveState.status === "error" && (
            <span className="inline-flex items-center gap-1 text-sm text-destructive-ink">
              <AlertTriangle className="h-4 w-4" /> {saveState.message}
            </span>
          )}
        </div>
        </PermissionFieldset>
        </>}
      </div>

      {/* Status card */}
      {isConnected && (
        <div className="rounded-xl border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">
            {t("googleWorkspaceIntegration.connectionDetails")}
          </h2>
          <div className="mt-4 space-y-2 text-sm">
            <div className="flex justify-between text-muted-foreground">
              <span>{t("googleWorkspaceIntegration.domain")}</span>
              <span className="text-foreground">
                {connection?.customerDomain}
              </span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("googleWorkspaceIntegration.adminImpersonated")}</span>
              <span className="text-foreground">{connection?.adminEmail}</span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("googleWorkspaceIntegration.serviceAccount")}</span>
              <span className="text-foreground">
                {connection?.serviceAccountEmail}
              </span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("googleWorkspaceIntegration.lastVerified")}</span>
              <span className="text-foreground">
                {connection?.lastVerifiedAt
                  ? formatDateTime(connection.lastVerifiedAt)
                  : t("googleWorkspaceIntegration.never")}
              </span>
            </div>
          </div>
        </div>
      )}
      </>
      )}
      <ConfirmDialog
        open={confirmingDisconnect}
        onClose={() => setConfirmingDisconnect(false)}
        onConfirm={() => {
          setConfirmingDisconnect(false);
          void handleDisconnect();
        }}
        title={t("googleWorkspaceIntegration.disconnectConfirm.title")}
        message={t("googleWorkspaceIntegration.disconnectConfirm.message", {
          domain: connection?.customerDomain ?? "",
        })}
        confirmLabel={t("googleWorkspaceIntegration.disconnect")}
        confirmTestId="google-workspace-disconnect-confirm"
      />
    </div>
  );
}
