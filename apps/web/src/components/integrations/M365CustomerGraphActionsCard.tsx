import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Info,
  Loader2,
  PauseCircle,
  RefreshCw,
  Unplug,
  UserCog,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { M365_PERMISSION_PROFILES } from "@breeze/shared";
import { fetchWithAuth } from "../../stores/auth";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useOrgStore } from "../../stores/orgStore";
import { useJwtClaims } from "../../lib/authScope";
import { usePermissions } from "../../lib/permissions";
import { handleActionError, runAction } from "../../lib/runAction";
import { showToast } from "../shared/Toast";
import { navigateToMicrosoftLogin } from "@/lib/navigation";
import { formatDateTime } from "@/lib/dateTimeFormat";
import "@/lib/i18n";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { M365ConfirmTenantPanel, M365ConsentSteps } from "./M365ConfirmTenantPanel";
import { parseOnboardingAvailability } from "./m365ConsentSummary";
import type { M365ConsentStepSummary, M365OnboardingAvailability } from "./m365ConsentSummary";

const STATUSES = [
  "pending-consent",
  "verifying",
  "active",
  "degraded",
  "suspended",
  "revoked",
] as const;
type ConnectionStatus = (typeof STATUSES)[number];

// Actions mirrors the read lifecycle-outcome enum. Grant reconciliation reads
// the app's appRoleAssignments and the Microsoft Graph role list, which Graph
// can gate on Application.Read.All; the actions manifest does not hold it (and
// granting it by hand is itself unexpected drift). The executor falls back to
// its token and the manifest's fixed role ids, but when those cannot verify the
// grants a tenant reports `grant_reconciliation_unavailable` here too (#12085)
// and it needs its own explanation rather than the generic `unknown` copy.
const STABLE_ERROR_CODES = [
  "consent_expired",
  "consent_state_mismatch",
  "consent_cancelled",
  "conditional_access_blocked",
  "consent_provider_error",
  "user_consent_blocked",
  "admin_roles_claim_missing",
  "admin_role_required",
  "tenant_mismatch",
  "tenant_already_bound",
  "credential_unavailable",
  "identity_token_invalid",
  "application_token_invalid",
  "grant_missing",
  "grant_unexpected",
  "manifest_stale",
  "organization_probe_failed",
  "grant_reconciliation_unavailable",
  "executor_unavailable",
] as const;
type StableErrorCode = (typeof STABLE_ERROR_CODES)[number];

const GRANT_HEALTH_STATES = [
  "active",
  "degraded",
  "missing",
  "unexpected",
  "both",
  "manifest-stale",
] as const;
type GrantHealthState = (typeof GRANT_HEALTH_STATES)[number];

export const M365_CUSTOMER_GRAPH_ACTIONS_CALLBACK_RESULTS = [
  "active",
  "degraded",
  ...STABLE_ERROR_CODES,
  // Not an outcome: the identity callback parked a verified tenant and the
  // operator must confirm it before Microsoft's consent screen (#7913 W03).
  "confirm-tenant",
] as const;
export type M365CustomerGraphActionsCallbackResult =
  (typeof M365_CUSTOMER_GRAPH_ACTIONS_CALLBACK_RESULTS)[number];

interface M365CustomerGraphActionsCardProps {
  callbackResult?: M365CustomerGraphActionsCallbackResult | null;
  callbackRefreshKey?: number;
  /** Reports load state and connection identity to the tenant section. */
  onStateChange?: (summary: M365ConsentStepSummary) => void;
  /** The tenant panel header already shows the tenant name and ID. */
  hideTenantIdentity?: boolean;
  /**
   * Whether Read access (step 1) is connected. `false` shows the note that AI
   * lookups and reports need it; omitted means the caller does not know.
   */
  readConnected?: boolean;
  /** Who the pre-flight names as the tenant to sign in to (tenant or org name). */
  consentTarget?: string | null;
}

type Grant = {
  resourceApplicationId: string;
  /**
   * Null only for a Microsoft Graph role seen in the token's roles claim that
   * the manifest does not name (graph_token_only drift, #12085); such a grant
   * always carries its value.
   */
  appRoleId: string | null;
  value: string | null;
};

const GRANT_RECONCILIATION_MODES = ["exact", "graph_token_only"] as const;
type GrantReconciliationMode = (typeof GRANT_RECONCILIATION_MODES)[number];
const MICROSOFT_GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000";

/** Stable identity for keys and de-duplication; a null-id grant keys by value. */
function grantKey(grant: Grant): string {
  return `${grant.resourceApplicationId}:${grant.appRoleId ?? `value:${grant.value ?? ""}`}`;
}

type Connection = {
  id: string;
  tenantId: string | null;
  clientId: string | null;
  displayName: string | null;
  status: ConnectionStatus;
  grantHealth: GrantHealthState;
  manifestVersion: number;
  currentManifestVersion: number;
  observedGrants: Grant[];
  missingGrants: Grant[];
  unexpectedGrants: Grant[];
  grantsVerifiedAt: string | null;
  grantReconciliationMode: GrantReconciliationMode | null;
  lastVerifiedAt: string | null;
  lastErrorCode: string | null;
};

type Envelope = {
  profile: {
    id: "customer-graph-actions";
    displayName: string;
    // Was the literal 1. The manifest is the source of truth; pinning a number
    // here would have to be edited on every bump.
    manifestVersion: number;
    requiredGrants: Grant[];
  };
  onboardingEnabled: boolean;
  onboardingAvailability: M365OnboardingAvailability;
  connection: Connection | null;
};

type LoadState = "unavailable" | "loading" | "ready" | "error";
type ActionName = "consent" | "upgrade" | "retest" | "disconnect";
type OrgGeneration = {
  orgId: string | null;
  generation: number;
  requestSequence: number;
};
type ScopedLoad = {
  scope: OrgGeneration;
  state: LoadState;
  data: Envelope | null;
};
type ScopedAction = { scope: OrgGeneration; name: ActionName };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function parseGrant(value: unknown): Grant | null {
  if (!isRecord(value) || !hasExactKeys(value, ["resourceApplicationId", "appRoleId", "value"])) return null;
  const unresolvedGraphRole = value.appRoleId === null
    && value.resourceApplicationId === MICROSOFT_GRAPH_APP_ID
    && typeof value.value === "string";
  if (
    typeof value.resourceApplicationId !== "string"
    || !GUID.test(value.resourceApplicationId)
    || (!unresolvedGraphRole && (typeof value.appRoleId !== "string" || !GUID.test(value.appRoleId)))
    || (value.value !== null && (
      typeof value.value !== "string"
      || value.value.length < 1
      || value.value.length > 160
    ))
  ) return null;
  return {
    resourceApplicationId: value.resourceApplicationId,
    appRoleId: value.appRoleId as string | null,
    value: value.value as string | null,
  };
}

function parseGrants(value: unknown): Grant[] | null {
  if (!Array.isArray(value) || value.length > 64) return null;
  const grants = value.map(parseGrant);
  if (grants.some((grant) => grant === null)) return null;
  const parsed = grants as Grant[];
  const unique = new Set(parsed.map(grantKey));
  return unique.size === parsed.length ? parsed : null;
}

const TRUSTED_PROFILE = M365_PERMISSION_PROFILES["customer-graph-actions"];

// The two roles every connection held before the W05 write catalog (manifest
// v2). A kept-stale row (manifest older than current) is still executing on
// exactly these, so losing one of them is a revocation, not an expected gap.
const PRE_W05_ROLE_VALUES = new Set(["User.ReadWrite.All", "User-PasswordProfile.ReadWrite.All"]);
/** Role value -> i18n key suffix. Role values contain dots, which i18next
 *  reads as key nesting, so they can never be used as keys directly. */
const ROLE_PURPOSE_KEY: Record<string, string> = {
  "User.ReadWrite.All": "userReadWrite",
  "User-PasswordProfile.ReadWrite.All": "userPasswordProfile",
  "User.RevokeSessions.All": "userRevokeSessions",
  "GroupMember.ReadWrite.All": "groupMember",
  "DeviceManagementManagedDevices.PrivilegedOperations.All": "intunePrivileged",
  "MailboxSettings.ReadWrite": "mailboxSettings",
  "Organization.Read.All": "organizationRead",
};

function grantTuple(grant: Grant): string {
  return `${grant.resourceApplicationId.toLowerCase()}:${(grant.appRoleId ?? "").toLowerCase()}:${grant.value}`;
}

function matchesTrustedManifest(grants: Grant[]): boolean {
  const expected = [...(TRUSTED_PROFILE.applicationPermissionAssignments ?? [])]
    .map(grantTuple)
    .sort();
  const actual = grants.map(grantTuple).sort();
  return actual.length === expected.length
    && actual.every((grant, index) => grant === expected[index]);
}

function parseTimestamp(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return undefined;
  return value;
}

function parseReconciliationMode(value: unknown): GrantReconciliationMode | null | undefined {
  // Absent (an API that predates #12085) reads as unknown → null.
  if (value === undefined || value === null) return null;
  return typeof value === "string" && (GRANT_RECONCILIATION_MODES as readonly string[]).includes(value)
    ? value as GrantReconciliationMode
    : undefined;
}

function parseConnection(raw: unknown): Connection | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  // `grantReconciliationMode` is optional on the wire; every other key stays
  // strictly required.
  const { grantReconciliationMode: rawMode, ...value } = raw;
  const grantReconciliationMode = parseReconciliationMode(rawMode);
  if (grantReconciliationMode === undefined) return undefined;
  const keys = [
    "id", "tenantId", "clientId", "displayName", "status", "grantHealth",
    "manifestVersion", "currentManifestVersion",
    "observedGrants", "missingGrants", "unexpectedGrants", "grantsVerifiedAt",
    "lastVerifiedAt", "lastErrorCode",
  ];
  if (!hasExactKeys(value, keys)) return undefined;
  const observedGrants = parseGrants(value.observedGrants);
  const missingGrants = parseGrants(value.missingGrants);
  const unexpectedGrants = parseGrants(value.unexpectedGrants);
  const grantsVerifiedAt = parseTimestamp(value.grantsVerifiedAt);
  const lastVerifiedAt = parseTimestamp(value.lastVerifiedAt);
  if (
    typeof value.id !== "string" || !GUID.test(value.id)
    || (value.tenantId !== null && (typeof value.tenantId !== "string" || !GUID.test(value.tenantId)))
    || (value.clientId !== null && (typeof value.clientId !== "string" || !GUID.test(value.clientId)))
    || (value.displayName !== null && typeof value.displayName !== "string")
    || typeof value.status !== "string" || !(STATUSES as readonly string[]).includes(value.status)
    || typeof value.manifestVersion !== "number" || !Number.isSafeInteger(value.manifestVersion) || value.manifestVersion < 1
    || typeof value.grantHealth !== "string"
      || !(GRANT_HEALTH_STATES as readonly string[]).includes(value.grantHealth)
    || typeof value.currentManifestVersion !== "number"
      || !Number.isSafeInteger(value.currentManifestVersion)
      || value.currentManifestVersion < 1
    || observedGrants === null || missingGrants === null || unexpectedGrants === null
    || grantsVerifiedAt === undefined || lastVerifiedAt === undefined
    || (value.lastErrorCode !== null && typeof value.lastErrorCode !== "string")
  ) return undefined;
  return {
    id: value.id,
    tenantId: value.tenantId as string | null,
    clientId: value.clientId as string | null,
    displayName: value.displayName as string | null,
    status: value.status as ConnectionStatus,
    grantHealth: value.grantHealth as GrantHealthState,
    manifestVersion: value.manifestVersion,
    currentManifestVersion: value.currentManifestVersion,
    observedGrants,
    missingGrants,
    unexpectedGrants,
    grantsVerifiedAt,
    grantReconciliationMode,
    lastVerifiedAt,
    lastErrorCode: value.lastErrorCode as string | null,
  };
}

function parseEnvelope(value: unknown): Envelope | null {
  if (!isRecord(value)) return null;
  // `onboardingAvailability` is optional on the wire (an API that predates it
  // omits it); every other key stays strictly required.
  const { onboardingAvailability: rawAvailability, ...rest } = value;
  if (!hasExactKeys(rest, ["profile", "onboardingEnabled", "connection"])) return null;
  const onboardingAvailability = typeof value.onboardingEnabled === "boolean"
    ? parseOnboardingAvailability(rawAvailability, value.onboardingEnabled)
    : null;
  if (onboardingAvailability === null) return null;
  if (!isRecord(value.profile) || !hasExactKeys(value.profile, ["id", "displayName", "manifestVersion", "requiredGrants"])) return null;
  const grants = parseGrants(value.profile.requiredGrants);
  const connection = parseConnection(value.connection);
  if (
    value.profile.id !== "customer-graph-actions"
    || typeof value.profile.displayName !== "string"
    || value.profile.manifestVersion !== TRUSTED_PROFILE.version
    || grants === null || !matchesTrustedManifest(grants)
    || typeof value.onboardingEnabled !== "boolean"
    || connection === undefined
  ) return null;
  return {
    profile: {
      id: "customer-graph-actions",
      displayName: value.profile.displayName,
      manifestVersion: TRUSTED_PROFILE.version,
      requiredGrants: grants,
    },
    onboardingEnabled: value.onboardingEnabled,
    onboardingAvailability,
    connection,
  };
}

function parseConsentUrl(value: unknown): string {
  if (!isRecord(value) || !hasExactKeys(value, ["adminConsentUrl"]) || typeof value.adminConsentUrl !== "string") {
    throw new Error("Invalid consent response");
  }
  const url = new URL(value.adminConsentUrl);
  if (url.protocol !== "https:" || url.hostname !== "login.microsoftonline.com") {
    throw new Error("Invalid consent response");
  }
  return url.toString();
}

function isStableErrorCode(value: string | null): value is StableErrorCode {
  return value !== null && (STABLE_ERROR_CODES as readonly string[]).includes(value);
}

function isRetestable(status: ConnectionStatus): boolean {
  return status === "active" || status === "degraded";
}

/**
 * The `errors.*` key for a stored lifecycle code. "Retest" wording only makes
 * sense where the Retest button is shown; a connection that cannot be retested
 * has to be connected again instead.
 */
function errorCopyKey(code: string, retestable: boolean): string {
  if (!isStableErrorCode(code)) return "unknown";
  return code === "executor_unavailable" && !retestable ? "executor_unavailablePending" : code;
}

/**
 * A retest passed only if the connection is active with nothing outstanding:
 * an active row kept on an older manifest still records `manifest_stale`.
 */
function retestPassed(connection: Connection | null): boolean {
  return connection?.status === "active" && connection.lastErrorCode === null;
}

/** The retest route answers `{ connection }`; anything else is not a verified result. */
function parseRetestedConnection(value: unknown): Connection | null {
  return isRecord(value) ? parseConnection(value.connection) ?? null : null;
}

function statusIcon(status: ConnectionStatus) {
  if (status === "active") return CheckCircle2;
  if (status === "degraded") return AlertTriangle;
  if (status === "suspended") return PauseCircle;
  if (status === "revoked") return Unplug;
  return Clock3;
}

function statusClass(status: ConnectionStatus): string {
  if (status === "active") return "border-success/30 bg-success/10 text-success";
  if (status === "degraded") return "border-warning/40 bg-warning/10 text-warning-foreground";
  if (status === "revoked") return "border-destructive/30 bg-destructive/10 text-destructive";
  return "border-border bg-muted text-muted-foreground";
}

function GrantList({ grants, testId }: { grants: Grant[]; testId?: string }) {
  const { t } = useTranslation("integrations");
  if (grants.length === 0) return <p className="text-sm text-muted-foreground">{t("m365CustomerGraphActions.none")}</p>;
  return (
    <ul className="space-y-1.5 text-sm">
      {grants.map((grant) => (
        <li key={grantKey(grant)} data-testid={testId} className="flex min-w-0 items-start gap-2">
          <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="break-words font-medium text-foreground">
            {grant.value ?? t("m365CustomerGraphActions.grants.unknownPermission", { appRoleId: grant.appRoleId })}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function M365CustomerGraphActionsCard({
  callbackResult = null,
  callbackRefreshKey = 0,
  onStateChange,
  hideTenantIdentity = false,
  readConnected,
  consentTarget = null,
}: M365CustomerGraphActionsCardProps) {
  const { t } = useTranslation("integrations");
  const currentOrgId = useOrgStore((value) => value.currentOrgId);
  const { can } = usePermissions();
  const jwt = useJwtClaims();
  const orgId = currentOrgId || (jwt.status === "resolved" && jwt.claims.scope === "organization" ? jwt.claims.orgId : null);
  const scopeRef = useRef<OrgGeneration>({ orgId, generation: 0, requestSequence: 0 });
  if (scopeRef.current.orgId !== orgId) {
    scopeRef.current = {
      orgId,
      generation: scopeRef.current.generation + 1,
      requestSequence: 0,
    };
  }
  const scope = scopeRef.current;
  const [loaded, setLoaded] = useState<ScopedLoad>({
    scope,
    state: orgId ? "loading" : "unavailable",
    data: null,
  });
  const [actionState, setActionState] = useState<ScopedAction | null>(null);
  const actionRef = useRef<ScopedAction | null>(null);
  // The pre-flight is scoped to the org generation it was opened for, so an
  // org switch closes it rather than carrying one org's warning to another.
  const [preflightScope, setPreflightScope] = useState<OrgGeneration | null>(null);
  const preflightTriggerRef = useRef<HTMLButtonElement>(null);
  const preflightHeadingRef = useRef<HTMLHeadingElement>(null);
  const preflightId = useId();
  // Keeps the connection it was opened for; an organization switch closes it.
  const [disconnectQuestion, setDisconnectQuestion] = useState<{ scope: OrgGeneration; connection: Connection } | null>(null);
  const mayWrite = can("organizations", "write");
  // A tenant belongs to the whole organization: with a limit to some sites the card shows its state and offers nothing. The step above it says why.
  const siteLimited = useSiteLimit() === "limited" && mayWrite;
  const canWrite = mayWrite && !siteLimited;
  useCloseWhenSiteLimited(siteLimited, disconnectQuestion !== null || preflightScope !== null, () => {
    setDisconnectQuestion(null);
    setPreflightScope(null);
  });
  const isCurrent = useCallback((target: OrgGeneration) => scopeRef.current === target, []);

  const load = useCallback(async (target: OrgGeneration) => {
    if (!isCurrent(target)) return;
    const sequence = ++target.requestSequence;
    if (!target.orgId) {
      setLoaded({ scope: target, state: "unavailable", data: null });
      return;
    }
    setLoaded({ scope: target, state: "loading", data: null });
    try {
      const response = await fetchWithAuth(`/m365/customer-graph-actions/connections?orgId=${target.orgId}`);
      const raw = await response.json().catch(() => null);
      const parsed = response.ok ? parseEnvelope(raw) : null;
      if (!isCurrent(target) || sequence !== target.requestSequence) return;
      setLoaded({
        scope: target,
        state: parsed ? "ready" : "error",
        data: parsed,
      });
    } catch {
      if (isCurrent(target) && sequence === target.requestSequence) {
        setLoaded({ scope: target, state: "error", data: null });
      }
    }
  }, [isCurrent]);

  useEffect(() => {
    void load(scope);
    return () => { scope.requestSequence += 1; };
  }, [callbackRefreshKey, load, scope]);

  const scopedRequest = useCallback(async (
    target: OrgGeneration,
    request: () => Promise<Response>,
    stalePayload: unknown,
  ): Promise<Response> => {
    const silentResponse = () => new Response(JSON.stringify(stalePayload), {
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
    });
    let response: Response;
    try {
      response = await request();
    } catch (error) {
      if (!isCurrent(target)) return silentResponse();
      throw error;
    }

    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      if (!isCurrent(target)) return silentResponse();
      throw error;
    }
    if (!isCurrent(target)) return silentResponse();

    const bodylessStatus = response.status === 204
      || response.status === 205
      || response.status === 304;
    return new Response(bodylessStatus ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  }, [isCurrent]);

  const perform = useCallback(async (
    target: OrgGeneration,
    name: ActionName,
    task: () => Promise<void>,
  ) => {
    if (actionRef.current?.scope === target) return;
    const nextAction = { scope: target, name };
    actionRef.current = nextAction;
    if (isCurrent(target)) setActionState(nextAction);
    try {
      await task();
    } finally {
      if (actionRef.current === nextAction) actionRef.current = null;
      if (isCurrent(target)) {
        setActionState((current) => current === nextAction ? null : current);
      }
    }
  }, [isCurrent]);

  const loadState = loaded.scope === scope
    ? loaded.state
    : (orgId ? "loading" : "unavailable");
  const data = loaded.scope === scope ? loaded.data : null;
  const action = actionState?.scope === scope ? actionState.name : null;

  const startConsent = useCallback(() => {
    if (!orgId || !data || !canWrite || !data.onboardingEnabled) return;
    const target = scope;
    void perform(target, "consent", async () => {
      try {
        const url = await runAction<string>({
          request: () => scopedRequest(
            target,
            () => fetchWithAuth(`/m365/customer-graph-actions/connections/consent?orgId=${target.orgId}`, { method: "POST" }),
            { adminConsentUrl: "https://login.microsoftonline.com/organizations/" },
          ),
          parseSuccess: parseConsentUrl,
          errorFallback: t("m365CustomerGraphActions.actions.consentFailed"),
        });
        // Full-page hand-off to Microsoft. `navigateTo` is same-origin only and
        // would rewrite this URL to "/" — the dashboard (#11572).
        if (isCurrent(target)) navigateToMicrosoftLogin(url);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphActions.actions.consentFailed"));
        }
      }
    });
  }, [canWrite, data, isCurrent, orgId, perform, scope, scopedRequest, t]);

  const startUpgradeConsent = useCallback(() => {
    if (!orgId || !data?.connection || !canWrite || !data.onboardingEnabled) return;
    const target = scope;
    const connectionId = data.connection.id;
    // Upgrade consent keeps the row active and executing on the grants it
    // already holds; it does NOT use /connections/consent, which would move
    // the row to pending-consent and stop writes until the admin returns.
    void perform(target, "upgrade", async () => {
      try {
        const url = await runAction<string>({
          request: () => scopedRequest(
            target,
            () => fetchWithAuth(
              `/m365/customer-graph-actions/connections/${connectionId}/upgrade-consent?orgId=${target.orgId}`,
              { method: "POST" },
            ),
            { adminConsentUrl: "https://login.microsoftonline.com/organizations/" },
          ),
          parseSuccess: parseConsentUrl,
          errorFallback: t("m365CustomerGraphActions.v2.upgradeFailed"),
        });
        if (isCurrent(target)) navigateToMicrosoftLogin(url);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphActions.v2.upgradeFailed"));
        }
      }
    });
  }, [canWrite, data, isCurrent, orgId, perform, scope, scopedRequest, t]);

  const retest = useCallback(() => {
    if (
      !orgId
      || !data?.connection
      || !canWrite
      || !(["active", "degraded"] as ConnectionStatus[]).includes(data.connection.status)
    ) return;
    const target = scope;
    const connectionId = data.connection.id;
    void perform(target, "retest", async () => {
      try {
        const retested = await runAction<Connection | null>({
          request: () => scopedRequest(
            target,
            () => fetchWithAuth(`/m365/customer-graph-actions/connections/${connectionId}/retest?orgId=${target.orgId}`, { method: "POST" }),
            {},
          ),
          errorFallback: t("m365CustomerGraphActions.actions.retestFailed"),
          parseSuccess: parseRetestedConnection,
          successMessage: (result) => isCurrent(target) && retestPassed(result)
            ? t("m365CustomerGraphActions.actions.retestSucceeded")
            : "",
        });
        // The request completing is not the connection passing (#12085): a
        // retest that leaves it needing attention says so, with the stored reason.
        if (isCurrent(target) && !retestPassed(retested)) {
          const reason = retested?.lastErrorCode
            ? t(/* i18n-dynamic */ `m365CustomerGraphActions.errors.${errorCopyKey(retested.lastErrorCode, isRetestable(retested.status))}`)
            : undefined;
          showToast({
            type: "warning",
            message: t("m365CustomerGraphActions.actions.retestNeedsAttention"),
            ...(reason ? { detail: reason } : {}),
          });
        }
        if (isCurrent(target)) await load(target);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphActions.actions.retestFailed"));
        }
      }
    });
  }, [canWrite, data, isCurrent, load, orgId, perform, scope, scopedRequest, t]);

  const askDisconnect = useCallback(() => {
    if (!orgId || !data?.connection || !canWrite) return;
    setDisconnectQuestion({ scope, connection: data.connection });
  }, [canWrite, data, orgId, scope]);

  const disconnect = useCallback((target: OrgGeneration, connectionId: string) => {
    setDisconnectQuestion(null);
    if (!isCurrent(target)) return;
    void perform(target, "disconnect", async () => {
      try {
        await runAction({
          request: () => scopedRequest(
            target,
            () => fetchWithAuth(`/m365/customer-graph-actions/connections/${connectionId}/disconnect?orgId=${target.orgId}`, { method: "POST" }),
            {},
          ),
          errorFallback: t("m365CustomerGraphActions.actions.disconnectFailed"),
          successMessage: () => isCurrent(target)
            ? t("m365CustomerGraphActions.actions.disconnectSucceeded")
            : "",
        });
        if (isCurrent(target)) await load(target);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphActions.actions.disconnectFailed"));
        }
      }
    });
  }, [isCurrent, load, perform, scopedRequest, t]);

  const connection = data?.connection ?? null;

  // Report a projection of what this step loaded to the tenant section. The
  // callback is read through a ref so a parent passing an inline function
  // cannot turn this into a render loop.
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const summary = useMemo<M365ConsentStepSummary>(() => ({
    loadState,
    onboardingEnabled: data?.onboardingEnabled ?? false,
    onboardingAvailability: data?.onboardingAvailability ?? "instance_disabled",
    connection: connection
      ? {
          tenantId: connection.tenantId,
          displayName: connection.displayName,
          lastVerifiedAt: connection.lastVerifiedAt,
          status: connection.status,
        }
      : null,
  }), [connection, data, loadState]);
  useEffect(() => {
    onStateChangeRef.current?.(summary);
  }, [summary]);

  const preflightOpen = preflightScope === scope;
  useEffect(() => {
    if (preflightOpen) preflightHeadingRef.current?.focus();
  }, [preflightOpen]);
  const togglePreflight = () => {
    setPreflightScope(preflightOpen ? null : scope);
  };
  const closePreflight = () => {
    setPreflightScope(null);
    preflightTriggerRef.current?.focus();
  };
  const onPreflightKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    closePreflight();
  };
  const preflightTarget = connection?.displayName
    || consentTarget
    || t("m365CustomerGraphActions.preflight.defaultTarget");

  const manifestStale = !!connection && (
    connection.grantHealth === "manifest-stale"
    || connection.manifestVersion < connection.currentManifestVersion
  );
  const newRoleGrants = useMemo(
    () => (data?.profile.requiredGrants ?? []).filter((grant) => !PRE_W05_ROLE_VALUES.has(grant.value ?? "")),
    [data],
  );
  // While the manifest is stale the API reports every new role as missing.
  // That is expected (the upgrade notice explains it), so only roles the row
  // already had can be a genuine missing-grant error.
  const displayedMissingGrants = (connection?.missingGrants ?? []).filter(
    (grant) => !manifestStale || PRE_W05_ROLE_VALUES.has(grant.value ?? ""),
  );
  // A kept-stale row has lastErrorCode "manifest_stale", which can hide a
  // revoked pre-existing role. Read it off the observed grants instead.
  const revokedGrantValues = connection && manifestStale && connection.grantsVerifiedAt
    ? [...PRE_W05_ROLE_VALUES].filter((value) => !connection.observedGrants.some((grant) => grant.value === value))
    : [];
  const displayedUnexpectedGrants = connection?.unexpectedGrants ?? [];
  const unexpectedAlert = t("m365CustomerGraphActions.grants.unexpectedAlert");
  const canRetestConnection = connection?.status === "active" || connection?.status === "degraded";
  const StatusIcon = connection ? statusIcon(connection.status) : Unplug;
  // "Retest" wording only makes sense where the Retest button is shown; a
  // connection still pending consent has to be connected again instead.
  const errorKey = (code: string) => (code === "executor_unavailable" && connection && !canRetestConnection
    ? "executor_unavailablePending"
    : code);
  const errorCopy = useMemo(() => {
    if (!connection?.lastErrorCode) return null;
    // The callback banner above already says this; don't repeat it.
    if (callbackResult === connection.lastErrorCode) return null;
    return isStableErrorCode(connection.lastErrorCode)
      ? t(/* i18n-dynamic */ `m365CustomerGraphActions.errors.${errorKey(connection.lastErrorCode)}`)
      : t("m365CustomerGraphActions.errors.unknown");
  }, [connection, callbackResult, canRetestConnection, t]);
  const callbackCopy = callbackResult === "active"
    ? t("m365CustomerGraphActions.callback.active")
    : callbackResult === "degraded"
      ? t("m365CustomerGraphActions.callback.degraded")
      : callbackResult && callbackResult !== "confirm-tenant"
        ? t(/* i18n-dynamic */ `m365CustomerGraphActions.errors.${errorKey(callbackResult)}`)
        : null;
  const showConfirmTenant = callbackResult === "confirm-tenant" && !!orgId;
  const reloadAfterCancel = useCallback(() => { void load(scope); }, [load, scope]);

  // Onboarding is gated by an instance-level server flag, not by anything the
  // org can change. With nothing connected there is nothing to manage, so the
  // card collapses to its header and one neutral status line instead of a
  // permission list and a Connect button that can never be pressed.
  const instanceUnavailable = loadState === "ready" && !!data && !data.onboardingEnabled && !connection;
  const instanceUnavailableId = "customer-graph-actions-instance-unavailable";

  return (
    <section
      aria-labelledby="customer-graph-actions-title"
      aria-describedby={instanceUnavailable ? instanceUnavailableId : undefined}
      data-testid="m365-actions-step"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
            data-testid="m365-actions-step-icon"
          >
            <UserCog aria-hidden="true" className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h3 id="customer-graph-actions-title" className="text-base font-semibold text-foreground">
              <span className="font-normal text-muted-foreground">{t("m365TenantPanel.stepLabel", { number: 2 })} · </span>
              {t("m365CustomerGraphActions.stepTitle")}
            </h3>
            <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">{t("m365CustomerGraphActions.stepDescription")}</p>
          </div>
        </div>
        {connection && (
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${statusClass(connection.status)}`}>
            <StatusIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {t(/* i18n-dynamic */ `m365CustomerGraphActions.status.${connection.status}`)}
          </span>
        )}
      </div>

      {callbackCopy && (
        <p
          role={callbackResult === "active" ? "status" : "alert"}
          className={`mt-6 rounded-md p-3 text-sm ${
            callbackResult === "active"
              ? "bg-success/10 text-foreground"
              : "border border-warning/40 bg-warning/10 text-foreground"
          }`}
        >
          {callbackCopy}
        </p>
      )}

      {showConfirmTenant && orgId && !siteLimited && (
        <M365ConfirmTenantPanel
          key={orgId}
          apiBase="/m365/customer-graph-actions/connections/consent"
          orgId={orgId}
          canWrite={canWrite}
          onCancelled={reloadAfterCancel}
          testId="m365-actions-confirm-tenant"
        />
      )}

      {loadState === "unavailable" && (
        <p className="mt-6 rounded-md bg-muted p-4 text-sm text-muted-foreground">{t("m365CustomerGraphActions.selectOrganization")}</p>
      )}
      {loadState === "loading" && (
        <div className="mt-6 space-y-3" aria-label={t("m365CustomerGraphActions.loading")}>
          <div className="skeleton h-5 w-48" />
          <div className="skeleton h-4 w-full max-w-2xl" />
          <span className="sr-only">{t("m365CustomerGraphActions.loading")}</span>
        </div>
      )}
      {loadState === "error" && (
        <div role="alert" className="mt-6 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          {t("m365CustomerGraphActions.unavailable")}
        </div>
      )}

      {instanceUnavailable && (
        <p id={instanceUnavailableId} className="mt-4 text-sm text-muted-foreground">
          {data?.onboardingAvailability === "org_not_enabled"
            ? t("m365CustomerGraphActions.notEnabledForOrg")
            : t("m365CustomerGraphActions.notAvailableOnInstance")}
        </p>
      )}

      {loadState === "ready" && data && !instanceUnavailable && (
        <div className="mt-5 space-y-6">
          {readConnected === false && (
            <p
              data-testid="m365-actions-read-note"
              className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
            >
              <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
              {t("m365CustomerGraphActions.readRequiredNote")}
            </p>
          )}
          {!data.onboardingEnabled && (
            <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
              {t("m365CustomerGraphActions.onboardingUnavailable")}
            </p>
          )}
          {errorCopy && (
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">{errorCopy}</p>
          )}

          {connection && manifestStale && (
            <div
              data-testid="m365-actions-upgrade-notice"
              className="rounded-md border border-warning/40 bg-warning/10 p-4 text-sm text-foreground"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <div>
                  <p className="font-semibold">{t("m365CustomerGraphActions.v2.title")}</p>
                  <p className="mt-1">{t("m365CustomerGraphActions.v2.intro")}</p>
                  <p className="mt-1">{t("m365CustomerGraphActions.v2.keepsWorking")}</p>
                </div>
              </div>
              <ul className="mt-3 space-y-1.5">
                {newRoleGrants.map((grant) => {
                  const purposeKey = ROLE_PURPOSE_KEY[grant.value ?? ""] ?? "unknown";
                  return (
                    <li key={grantKey(grant)} data-testid="m365-actions-v2-purpose" className="flex items-start gap-2">
                      <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                      {t(/* i18n-dynamic */ `m365CustomerGraphActions.v2.purpose.${purposeKey}`)}
                    </li>
                  );
                })}
              </ul>
              {!siteLimited && <button
                type="button"
                onClick={startUpgradeConsent}
                disabled={!canWrite || !data.onboardingEnabled || action !== null}
                className="mt-3 inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                {action === "upgrade" && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
                {t("m365CustomerGraphActions.v2.upgradeAction")}
              </button>}
            </div>
          )}

          {revokedGrantValues.length > 0 && (
            <p
              role="alert"
              data-testid="m365-actions-revoked-grant"
              className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {t("m365CustomerGraphActions.v2.revokedGrant", { grants: revokedGrantValues.join(", ") })}
            </p>
          )}

          {connection && (
            <div className="border-t pt-5">
              <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
                {!hideTenantIdentity && (
                  <>
                    <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphActions.tenant")}</dt><dd className="mt-1 text-sm font-medium text-foreground">{connection.displayName || t("m365CustomerGraphActions.unnamedTenant")}</dd></div>
                    <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphActions.tenantId")}</dt><dd className="mt-1 break-all font-mono text-xs text-foreground">{connection.tenantId || t("m365CustomerGraphActions.notVerified")}</dd></div>
                  </>
                )}
                <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphActions.manifest")}</dt><dd className="mt-1 text-sm text-foreground">{t("m365CustomerGraphActions.manifestVersion", { version: connection.manifestVersion })}</dd></div>
                <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphActions.grants.grantsVerifiedAt")}</dt><dd className="mt-1 text-sm text-foreground">{connection.grantsVerifiedAt ? formatDateTime(connection.grantsVerifiedAt) : t("m365CustomerGraphActions.never")}</dd></div>
                <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphActions.lastVerifiedAt")}</dt><dd className="mt-1 text-sm text-foreground">{connection.lastVerifiedAt ? formatDateTime(connection.lastVerifiedAt) : t("m365CustomerGraphActions.never")}</dd></div>
              </dl>
              {connection.grantReconciliationMode === "graph_token_only" && (
                <p
                  data-testid="m365-actions-graph-token-only"
                  className="mt-4 flex items-start gap-2 text-sm text-muted-foreground"
                >
                  <Info aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{t("m365CustomerGraphActions.grants.graphTokenOnly")}</span>
                </p>
              )}
            </div>
          )}

          <details className="group border-t pt-5" data-testid="m365-actions-permissions">
            <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
              <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-90" />
              {t("m365CustomerGraphActions.showPermissions")}
            </summary>
            <div className="mt-3 grid gap-6 lg:grid-cols-2">
              <div>
                <h4 className="mb-3 text-sm font-semibold text-foreground">{t("m365CustomerGraphActions.grants.required")}</h4>
                <GrantList grants={data.profile.requiredGrants} testId="required-grant" />
              </div>
              {connection && (
                <div>
                  <h4 className="mb-3 text-sm font-semibold text-foreground">{t("m365CustomerGraphActions.grants.observed")}</h4>
                  <GrantList grants={connection.observedGrants} />
                </div>
              )}
            </div>
          </details>

          {connection && (displayedMissingGrants.length > 0 || displayedUnexpectedGrants.length > 0) && (
            <div className="grid gap-6 border-t pt-5 lg:grid-cols-2">
              {displayedMissingGrants.length > 0 && (
                <div>
                  <h4 className="mb-3 text-sm font-semibold text-foreground">{t("m365CustomerGraphActions.grants.missing")}</h4>
                  <GrantList grants={displayedMissingGrants} />
                </div>
              )}
              {displayedUnexpectedGrants.length > 0 && (
                <div role="alert" aria-label={unexpectedAlert} className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-destructive">
                  <div className="mb-3 flex items-center gap-2 font-semibold"><AlertTriangle aria-hidden="true" className="h-4 w-4" />{unexpectedAlert}</div>
                  <GrantList grants={displayedUnexpectedGrants} />
                </div>
              )}
            </div>
          )}

          {!siteLimited && <div className="flex flex-col gap-3 border-t pt-5 sm:flex-row sm:flex-wrap sm:items-center">
            <button
              ref={preflightTriggerRef}
              type="button"
              onClick={togglePreflight}
              aria-expanded={preflightOpen}
              aria-controls={preflightOpen ? preflightId : undefined}
              disabled={!canWrite || !data.onboardingEnabled || action !== null}
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              {connection?.tenantId ? t("m365CustomerGraphActions.actions.reconsent") : t("m365CustomerGraphActions.actions.grant")}
            </button>
            {connection && (
              <>
                {canRetestConnection && (
                  <button type="button" onClick={retest} disabled={!canWrite || action !== null} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50">
                    <RefreshCw aria-hidden="true" className={`h-4 w-4 ${action === "retest" ? "animate-spin" : ""}`} />{t("m365CustomerGraphActions.actions.retest")}
                  </button>
                )}
                <button type="button" onClick={askDisconnect} disabled={!canWrite || action !== null} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-destructive/40 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-destructive disabled:cursor-not-allowed disabled:opacity-50">
                  <Unplug aria-hidden="true" className="h-4 w-4" />{t("m365CustomerGraphActions.actions.disconnect")}
                </button>
              </>
            )}
            {!canWrite && <p className="text-sm text-muted-foreground">{t("m365CustomerGraphActions.actions.permissionRequired")}</p>}
          </div>}

          {preflightOpen && (
            <div
              id={preflightId}
              role="region"
              aria-labelledby={`${preflightId}-title`}
              data-testid="m365-actions-preflight"
              onKeyDown={onPreflightKeyDown}
              className="rounded-lg bg-muted/60 p-4 sm:p-5"
            >
              <h4
                id={`${preflightId}-title`}
                ref={preflightHeadingRef}
                tabIndex={-1}
                className="text-sm font-semibold text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                {t("m365CustomerGraphActions.preflight.title")}
              </h4>
              <p className="mt-3 text-sm text-foreground">{t("m365CustomerGraphActions.preflight.canDoIntro")}</p>
              <ul className="mt-2 space-y-1.5 text-sm text-foreground">
                <li className="flex items-start gap-2">
                  <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  {t("m365CustomerGraphActions.preflight.resetPasswords")}
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  {t("m365CustomerGraphActions.preflight.disableSignIn")}
                </li>
              </ul>
              <p className="mt-3 max-w-prose text-sm text-foreground">
                {t("m365CustomerGraphActions.preflight.adminRequired", { target: preflightTarget })}
              </p>
              <M365ConsentSteps className="mt-3" />
              <p className="mt-2 max-w-prose text-sm text-muted-foreground">
                {t("m365CustomerGraphActions.preflight.revoke")}
              </p>
              <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
                <button
                  type="button"
                  onClick={startConsent}
                  disabled={!canWrite || !data.onboardingEnabled || action !== null}
                  className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {action === "consent" && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
                  {t("m365CustomerGraphActions.preflight.continue")}
                </button>
                <button
                  type="button"
                  onClick={closePreflight}
                  className="inline-flex min-h-11 items-center justify-center rounded-md border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                >
                  {t("common:actions.cancel")}
                </button>
              </div>
            </div>
          )}

          <p className="text-xs leading-5 text-muted-foreground">
            {t("m365CustomerGraphActions.microsoftConsentHelp")} {" "}
            <a href="https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-application-permissions" target="_blank" rel="noreferrer noopener" className="font-medium text-primary underline-offset-4 hover:underline">{t("m365CustomerGraphActions.microsoftConsentDocs")}</a>
          </p>
        </div>
      )}
      {disconnectQuestion?.scope === scope && (
        <ConfirmDialog
          open
          onClose={() => setDisconnectQuestion(null)}
          onConfirm={() => disconnect(disconnectQuestion.scope, disconnectQuestion.connection.id)}
          title={t("m365CustomerGraphActions.actions.disconnectTitle", {
            tenant: disconnectQuestion.connection.displayName ?? disconnectQuestion.connection.tenantId,
          })}
          message={t("m365CustomerGraphActions.actions.disconnectWarning")}
          confirmLabel={t("m365CustomerGraphActions.actions.disconnect")}
          confirmTestId="m365-actions-disconnect-confirm"
          dialogTestId="m365-actions-disconnect-dialog"
        />
      )}
    </section>
  );
}
