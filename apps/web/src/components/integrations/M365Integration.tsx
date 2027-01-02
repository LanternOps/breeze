import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Save,
  Unplug,
  Building2,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { ActionError, handleActionError, runAction } from "../../lib/runAction";
import { CHIP_TONE } from "../shared/chipTones";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useOrgStore } from "../../stores/orgStore";
import { useJwtClaims } from "../../lib/authScope";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import PermissionFieldset, { useMayChange } from "../settings/PermissionFieldset";
import { ErrorState } from "../shared/states/ErrorState";
import { LoadingState } from "../shared/states/LoadingState";
import { StateRegion } from "../shared/states/StateRegion";
import SiteLimitNotice from "../shared/SiteLimitNotice";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import type { M365LegacyStatus } from "./m365ConsentSummary";
import MaturityBadge from "../shared/MaturityBadge";
import { OrgInText } from "../settings/OrgName";
import { useUnsavedForm } from "../settings/unsavedForms";

type Connection = {
  connected: boolean;
  tenantId?: string;
  clientId?: string;
  displayName?: string | null;
  status?: string;
  lastVerifiedAt?: string | null;
};

type SaveState = {
  status: "idle" | "saving" | "saved" | "error";
  message?: string;
};

interface M365IntegrationProps {
  /** Reports the legacy connection's state so the tenant section can order the sub-tab. */
  onStatusChange?: (status: M365LegacyStatus) => void;
  /** Label the card "Legacy" (an existing direct connection alongside the consent path). */
  legacyBadge?: boolean;
  /** Say that this direct connection wins over a consent connection for the same tenant. */
  showPrecedenceNote?: boolean;
  /** Consent-based onboarding is available for this org: point admins at it instead. */
  consentAvailable?: boolean;
}

type OrgNameSource = {
  organizations?: { id: string; name: string }[];
};

// Same canonical Entra tenant GUID shape the API enforces (routes/m365.ts).
const TENANT_GUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * One card per organization: with another one in the store the card starts
 * over, so a connection never stays on screen (or gets saved, or disconnected)
 * under another organization's name.
 */
export default function M365Integration(props: M365IntegrationProps = {}) {
  const currentOrgId = useOrgStore((value) => value.currentOrgId);
  const { t } = useTranslation("integrations");
  return (
    <StateRegion key={currentOrgId ?? "none"} label={t("m365Integration.legacyHeading")}>
      <M365ConnectionCard {...props} />
    </StateRegion>
  );
}

function M365ConnectionCard({
  onStatusChange,
  legacyBadge = false,
  showPrecedenceNote = false,
  consentAvailable = false,
}: M365IntegrationProps) {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write");
  // The connection holds for the whole organization: with a limit to some sites there is no form, only its state.
  const siteLimited = useSiteLimit() === "limited" && mayChange;
  const fieldId = useId();
  const currentOrgId = useOrgStore((value) => value.currentOrgId);
  const jwt = useJwtClaims();
  const orgId = currentOrgId || (jwt.status === "resolved" && jwt.claims.scope === "organization" ? jwt.claims.orgId : null);
  const orgName = useOrgStore((value) => {
    const organizations = (value as OrgNameSource).organizations;
    return orgId && Array.isArray(organizations)
      ? organizations.find((org) => org.id === orgId)?.name ?? null
      : null;
  });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState(false);
  const [connection, setConnection] = useState<Connection | null>(null);

  const [tenantId, setTenantId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  // What the form was filled with or last saved as: only a difference from it is unsaved text.
  const [kept, setKept] = useState({ tenantId: "", clientId: "" });
  const typed = useRef({ tenantId, clientId, clientSecret });
  typed.current = { tenantId, clientId, clientSecret };
  // What the last save sent, until a read has filled the form after it.
  const sent = useRef<typeof typed.current | null>(null);
  /** With `since`, what is no longer as it was sent then was typed in the meantime, and stays. */
  const fillForm = (from: Pick<Connection, "tenantId" | "clientId"> | null, since: typeof sent.current = null) => {
    sent.current = null;
    const filled = { tenantId: from?.tenantId ?? "", clientId: from?.clientId ?? "" };
    setKept(filled);
    if (!since || typed.current.tenantId === since.tenantId) setTenantId(filled.tenantId);
    if (!since || typed.current.clientId === since.clientId) setClientId(filled.clientId);
    // The save itself has emptied this one.
    if (since) return;
    setClientSecret("");
    setShowSecret(false);
  };
  useUnsavedForm(tenantId !== kept.tenantId || clientId !== kept.clientId || clientSecret !== "");

  const [saveState, setSaveState] = useState<SaveState>({ status: "idle" });

  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);

  const isConnected = !!connection?.connected;
  // What was typed before the limit was known is gone, the secret first of all.
  useCloseWhenSiteLimited(siteLimited, !loading, () => {
    fillForm(connection);
    setConfirmingDisconnect(false);
    setSaveState({ status: "idle" });
  });

  const status: M365LegacyStatus = loading
    ? "loading"
    : notEnabled
      ? "not-enabled"
      : isConnected
        ? "connected"
        : loadError
          ? "error"
          : "disconnected";
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  useEffect(() => {
    onStatusChangeRef.current?.(status);
  }, [status]);
  const tenantIdInvalid =
    tenantId.trim().length > 0 && !TENANT_GUID_REGEX.test(tenantId.trim());
  // The stored secret belongs to the tenant and app it was entered for: with
  // either one edited it has to be entered again (the server refuses otherwise).
  const same = (value: string, stored?: string | null) =>
    value.trim().toLowerCase() === (stored ?? "").trim().toLowerCase();
  const keepsStoredSecret =
    isConnected && same(tenantId, connection?.tenantId) && same(clientId, connection?.clientId);
  const canSave =
    tenantId.trim().length > 0 &&
    !tenantIdInvalid &&
    clientId.trim().length > 0 &&
    (clientSecret.trim().length > 0 || keepsStoredSecret);

  const fetchConnection = useCallback(async () => {
    const since = sent.current;
    try {
      const res = await fetchWithAuth("/m365/connection");
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        const errorText = String((json as Record<string, unknown>).error ?? "");
        // A disabled feature flag (M365_ENABLED off) darks the whole /m365 route
        // group with a 404 "...is not enabled" body. That is a normal state, not
        // a failure — render a calm empty state, not a red error.
        if (res.status === 404 && /not enabled/i.test(errorText)) {
          setNotEnabled(true);
          return;
        }
        setLoadError(
          t("m365Integration.loadConnectionFailedStatus", {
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
        t("m365Integration.loadConnectionFailed", {
          reason: err instanceof Error ? err.message : t("m365Integration.networkError"),
        }),
      );
    }
  }, []);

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
    sent.current = { tenantId, clientId, clientSecret };
    try {
      const res = await fetchWithAuth("/m365/connection", {
        method: "POST",
        body: JSON.stringify({
          tenantId: tenantId.trim(),
          clientId: clientId.trim(),
          // Left out when blank: the server then keeps the stored secret.
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const hint = (json as Record<string, unknown>).hint;
        setSaveState({
          status: "error",
          message: `${(json as Record<string, unknown>).error ?? t("m365Integration.failedToSave")}${hint ? ` — ${hint}` : ""}`,
        });
        return;
      }
      setSaveState({
        status: "saved",
        message: t("m365Integration.connectionVerifiedAndSaved"),
      });
      setKept({ tenantId, clientId });
      if (typed.current.clientSecret === clientSecret) {
        setClientSecret("");
        setShowSecret(false);
      }
      await fetchConnection();
    } catch (err) {
      setSaveState({
        status: "error",
        message:
          err instanceof Error
            ? err.message
            : t("m365Integration.networkError"),
      });
    }
  };

  const handleDisconnect = async () => {
    setConfirmingDisconnect(false);
    setSaveState({ status: "saving" });
    try {
      await runAction({
        request: () => fetchWithAuth("/m365/connection", { method: "DELETE" }),
        errorFallback: t("m365Integration.failedToDisconnect"),
        successMessage: t("m365Integration.disconnectedToast"),
      });
      setSaveState({ status: "idle" });
      setConnection({ connected: false });
      fillForm(null);
    } catch (err) {
      setSaveState({
        status: "error",
        message: err instanceof ActionError ? err.message : t("m365Integration.networkError"),
      });
      handleActionError(err, t("m365Integration.failedToDisconnect"));
    }
  };

  if (loading) {
    return <LoadingState layout="block" testId="m365-loading" />;
  }

  if (notEnabled) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Building2 className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">
              {t("m365Integration.microsoft365")}
              <MaturityBadge feature="m365" className="ml-2 align-middle" />
            </h2>
            <p className="text-sm text-muted-foreground">
              {t("m365Integration.connectAnEntraAzureADAppRegistrationSo")}
            </p>
          </div>
        </div>
        <div
          className="rounded-lg border bg-card p-6 text-sm text-muted-foreground"
          data-testid="m365-not-enabled"
        >
          <p className="font-medium text-foreground">
            {t("m365Integration.microsoft365IntegrationIsNotEnabledOnThis")}
          </p>
          <p className="mt-1">
            {t("m365Integration.anAdministratorEnablesItBySetting")}{" "}
            <code className="rounded bg-muted px-1">M365_ENABLED</code>{" "}
            {t("m365Integration.onTheAPIServerThenReloadingThisPage")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Building2 className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words text-lg font-semibold [&_a_span]:line-clamp-none [&_a_span]:whitespace-normal [&_a_span]:[word-break:normal]">
              {orgName
                ? <OrgInText id={orgId} name={orgName}>{(org) => t("m365Integration.legacyHeadingForOrg", { orgName: org })}</OrgInText>
                : t("m365Integration.legacyHeading")}
              <MaturityBadge feature="m365" className="ml-2 align-middle" />
            </h2>
            {legacyBadge && (
              <span
                data-testid="m365-legacy-badge"
                className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground"
              >
                {t("m365Integration.legacyBadge")}
              </span>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            {t("m365Integration.legacyScopeSummary")}
          </p>
        </div>
        {loadError ? null : isConnected ? (
          <span className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.success}`}>
            <CheckCircle2 className="h-3.5 w-3.5" /> {t("common:states.active")}
          </span>
        ) : (
          <span className={`ml-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
            <Unplug className="h-3.5 w-3.5" /> {t("connectionCard.notConnected")}
          </span>
        )}
      </div>

      {showPrecedenceNote && (
        <p
          data-testid="m365-legacy-precedence-note"
          className="rounded-md bg-muted p-3 text-sm text-muted-foreground"
        >
          {t("m365Integration.precedenceNote")}
        </p>
      )}

      <div className="grid gap-3 rounded-lg border bg-muted/30 p-4 text-sm md:grid-cols-2">
        <div data-testid="m365-legacy-powers">
          <p className="font-medium">{t("m365Integration.powersHeading")}</p>
          <p className="mt-1 text-muted-foreground">{t("m365Integration.powersList")}</p>
        </div>
        <div data-testid="m365-legacy-does-not-power">
          <p className="font-medium">{t("m365Integration.doesNotPowerHeading")}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
            <li>{t("m365Integration.doesNotPowerSync")}</li>
            <li>
              <code className="rounded bg-muted px-1">m365_query_*</code>{" "}
              {t("m365Integration.doesNotPowerQueryTools")}
            </li>
            <li>{t("m365Integration.doesNotPowerReports")}</li>
          </ul>
        </div>
        {consentAvailable && !siteLimited && (
          <p
            data-testid="m365-legacy-use-consent"
            className="font-medium md:col-span-2"
          >
            {t("m365Integration.useConnectWithMicrosoft")}
          </p>
        )}
      </div>

      {/* Without a successful read there is no form: a connection may be stored
          behind the failure. */}
      {loadError ? (
        <ErrorState
          title={t("m365Integration.loadFailed")}
          message={loadError}
          onRetry={() => void load()}
          testId="m365-load-error"
        />
      ) : (
      <>
      {/* Where consent is available, its first step says it for the whole section. */}
      {siteLimited && !consentAvailable && <SiteLimitNotice about="microsoft365" />}
      {/* The answer to what was sent just before the limit was known. */}
      {siteLimited && saveState.status === "error" && <p role="alert" className="mt-2 text-sm text-destructive">{saveState.message}</p>}
      {/* Connection card */}
      {!siteLimited && <div className="rounded-xl border bg-card p-6 shadow-xs">
        <h3 className="text-base font-semibold">
          {t("m365Integration.connection")}
        </h3>
        <p className="mb-4 text-sm text-muted-foreground">
          {t("m365Integration.enterTheTenantIdAppClientIdAnd")}
          {!isConnected && t("m365Integration.savingRequiresMfa")}
        </p>

        <details className="mb-4 rounded-md border bg-muted/40 p-3 text-sm">
          <summary className="cursor-pointer font-medium">
            {t("m365Integration.howToGetTheTenantIdAppId")}
          </summary>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-muted-foreground">
            <li>
              {t("m365Integration.inThe")}
              <span className="font-medium text-foreground">
                {t("m365Integration.microsoftEntraAdminCenter")}
              </span>{" "}
              {t("m365Integration.entraMicrosoftComOrAzurePortalOpen")}
              <span className="font-medium text-foreground">
                {t("m365Integration.microsoftEntraIDAppRegistrations")}
              </span>
              {t("m365Integration.searchAllApplicationsFirst")}
              <span className="font-medium text-foreground">
                {t("m365Integration.allApplications")}
              </span>
              {t("m365Integration.searchAllApplicationsFirst2")}
              {t("m365Integration.pickAnExistingAppOrClick")}
              <span className="font-medium text-foreground">
                {t("m365Integration.newRegistration")}
              </span>{" "}
              {t("m365Integration.giveItANameChooseAccountsInThis")}
            </li>
            <li>
              {t("m365Integration.onTheApp")}
              <span className="font-medium text-foreground">
                {t("m365Integration.overview")}
              </span>
              {t("m365Integration.copyThe")}{" "}
              <span className="font-medium text-foreground">
                {t("m365Integration.directoryTenantID")}
              </span>{" "}
              {t("m365Integration.andThe")}{" "}
              <span className="font-medium text-foreground">
                {t("m365Integration.applicationClientID")}
              </span>{" "}
              {t("m365Integration.intoTheFieldsBelow")}
            </li>
            <li>
              {t("m365Integration.goTo")}
              <span className="font-medium text-foreground">
                {t(
                  "m365Integration.certificatesAndSecretsClientSecretsNewClientSecret",
                )}
              </span>
              {t("m365Integration.setADescriptionAndExpiry24MonthsMax")}{" "}
              <span className="font-medium text-foreground">
                {t("m365Integration.copyTheSecretValueImmediately")}
              </span>{" "}
              {t("m365Integration.notTheSecretIDItIsShownOnly")}
            </li>
            <li>
              {t("m365Integration.under")}
              <span className="font-medium text-foreground">
                {t("m365Integration.apiPermissions")}
              </span>
              {t("m365Integration.addTheMicrosoftGraph")}{" "}
              <span className="font-medium text-foreground">
                {t("m365Integration.application")}
              </span>{" "}
              {t("m365Integration.permissionsListedBelowThen")}{" "}
              <span className="font-medium text-foreground">
                {t("m365Integration.grantAdminConsent")}
              </span>
              .
            </li>
          </ol>
        </details>

        <PermissionFieldset allowed={mayChange}>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label htmlFor={`${fieldId}-tenant`} className="mb-1 block text-sm font-medium">
              {t("m365Integration.tenantID")}
            </label>
            <input
              id={`${fieldId}-tenant`}
              type="text"
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              placeholder={t("m365Integration.tenantIdGuidPlaceholder")}
              aria-invalid={tenantIdInvalid}
              aria-describedby={tenantIdInvalid ? `${fieldId}-tenant-hint` : undefined}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
            />
            {tenantIdInvalid && (
              <p
                id={`${fieldId}-tenant-hint`}
                data-testid="m365-tenant-id-hint"
                role="alert"
                className="mt-1 text-xs text-destructive-ink"
              >
                {t("m365Integration.tenantIdGuidHint")}
              </p>
            )}
          </div>

          <div>
            <label htmlFor={`${fieldId}-client`} className="mb-1 block text-sm font-medium">
              {t("m365Integration.appClientID")}
            </label>
            <input
              id={`${fieldId}-client`}
              type="text"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={t("m365Integration.applicationClientId")}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
            />
          </div>

          <div className="md:col-span-2">
            <label htmlFor={`${fieldId}-secret`} className="mb-1 block text-sm font-medium">
              {t("m365Integration.clientSecret")}
              {isConnected && (
                <span
                  className="ml-1 text-xs text-muted-foreground"
                  data-testid={keepsStoredSecret ? undefined : "m365-secret-required"}
                >
                  {keepsStoredSecret
                    ? t("m365Integration.leaveBlankToKeepTheStoredSecret")
                    : t("m365Integration.enterTheSecretAgain")}
                </span>
              )}
            </label>
            <div className="relative">
              <input
                id={`${fieldId}-secret`}
                type={showSecret ? "text" : "password"}
                autoComplete="new-password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={
                  keepsStoredSecret
                    ? t("m365Integration.clientSecretStoredPlaceholder")
                    : t("m365Integration.clientSecretPlaceholder")
                }
                className="h-10 w-full rounded-md border bg-background px-3 pr-10! text-sm pointer-coarse:pr-11! outline-hidden focus:ring-2 focus:ring-primary/30"
              />
              <button
                type="button"
                onClick={() => setShowSecret(!showSecret)}
                className="absolute right-0.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:right-0 pointer-coarse:h-11 pointer-coarse:w-11"
                aria-label={
                  showSecret
                    ? t("m365Integration.hideSecret")
                    : t("m365Integration.showSecret")
                }
              >
                {showSecret ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>
        </div>

        <div className={`mt-3 rounded-md border p-3 text-xs ${CHIP_TONE.warning}`}>
          {t("m365Integration.readsLookupGroupsSignInsNeed")}
          <span className="font-medium">User.Read.All</span>,{" "}
          <span className="font-medium">Group.Read.All</span>,{" "}
          <span className="font-medium">AuditLog.Read.All</span>
          {t("m365Integration.toUseTheDisableUserAndResetPassword")}{" "}
          <span className="font-medium">User.ReadWrite.All</span> +{" "}
          <span className="font-medium">
            User-PasswordProfile.ReadWrite.All
          </span>{" "}
          {t("m365Integration.andThe")}{" "}
          <span className="font-medium">
            {t("m365Integration.userAdministrator")}
          </span>{" "}
          {t("m365Integration.entraRole")}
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
              ? t("m365Integration.updateConnection")
              : t("m365Integration.saveAndVerify")}
          </button>
          {isConnected && (
            <button
              type="button"
              onClick={() => setConfirmingDisconnect(true)}
              disabled={saveState.status === "saving"}
              className="inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              <Unplug className="h-4 w-4" /> {t("m365Integration.disconnect")}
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
      </div>}

      {/* Status card */}
      {isConnected && (
        <div className="rounded-xl border bg-card p-6 shadow-xs">
          <h3 className="text-base font-semibold">
            {t("m365Integration.connectionDetails")}
          </h3>
          <div className="mt-4 space-y-2 text-sm">
            <div className="flex justify-between text-muted-foreground">
              <span>{t("m365Integration.tenant")}</span>
              <span className="text-foreground">
                {connection?.displayName ?? connection?.tenantId}
              </span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("m365Integration.tenantID")}</span>
              <span className="text-foreground">{connection?.tenantId}</span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("m365Integration.appClientID")}</span>
              <span className="text-foreground">{connection?.clientId}</span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("m365Integration.lastVerified")}</span>
              <span className="text-foreground">
                {connection?.lastVerifiedAt
                  ? formatDateTime(connection.lastVerifiedAt)
                  : t("m365Integration.never")}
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
        onConfirm={() => void handleDisconnect()}
        title={t("m365Integration.disconnectTitle")}
        message={
          <>
            {orgName && <strong className="block break-words text-foreground">{orgName}</strong>}
            {t("m365Integration.disconnectConfirm")}
          </>
        }
        confirmLabel={t("m365Integration.disconnect")}
        confirmTestId="m365-legacy-disconnect-confirm"
        dialogTestId="m365-legacy-disconnect-dialog"
      />
    </div>
  );
}
