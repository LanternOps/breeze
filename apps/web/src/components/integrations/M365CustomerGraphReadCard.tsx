import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Loader2,
  PauseCircle,
  RefreshCcwDot,
  RefreshCw,
  ShieldCheck,
  Unplug,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { M365_PERMISSION_PROFILES, isM365SyncDomain } from "@breeze/shared";
import type { M365SyncDomain } from "@breeze/shared";
import { fetchWithAuth } from "../../stores/auth";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useOrgStore } from "../../stores/orgStore";
import { useJwtClaims } from "../../lib/authScope";
import { usePermissions } from "../../lib/permissions";
import { handleActionError, runAction } from "../../lib/runAction";
import { showToast } from "../shared/Toast";
import { navigateToMicrosoftLogin } from "@/lib/navigation";
import { formatDateTime, formatRelativeTime } from "@/lib/dateTimeFormat";
import "@/lib/i18n";
import SiteLimitNotice from "../shared/SiteLimitNotice";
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
  "grant_reconciliation_unavailable",
  "grant_missing",
  "grant_unexpected",
  "manifest_stale",
  "organization_probe_failed",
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

// The domain vocabulary comes from @breeze/shared (M365_SYNC_DOMAINS), the same
// list the API's summary is built from, so the two cannot drift. A domain this
// bundle still does not know (a newer API, a rolling deploy) degrades to an
// "unknown" label; it must never fail the envelope and hide the tenant (#9392).
const SYNC_DOMAIN_WIRE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
// Bounds the parse, not the vocabulary: well above the real domain count.
const MAX_SYNC_DOMAINS = 64;

const SYNC_STATUSES = [
  "success", "partial", "needs_consent", "throttled", "error", "never",
] as const;
type SyncStatus = (typeof SYNC_STATUSES)[number];

type SyncDomainState = {
  /** The wire name, kept for React keys only; never rendered. */
  wireDomain: string;
  /** `null` when this bundle does not know the domain. */
  domain: M365SyncDomain | null;
  status: SyncStatus;
  asOf: string | null;
  truncated: boolean;
  unlicensed: boolean;
};
type SyncSummary = {
  lastSuccessAt: string | null;
  users: number | null;
  devices: number | null;
  domains: SyncDomainState[];
};

export const M365_CUSTOMER_GRAPH_READ_CALLBACK_RESULTS = [
  "active",
  "degraded",
  ...STABLE_ERROR_CODES,
  // Not an outcome: the identity callback parked a verified tenant and the
  // operator must confirm it before Microsoft's consent screen (#7913 W03).
  "confirm-tenant",
] as const;
export type M365CustomerGraphReadCallbackResult =
  (typeof M365_CUSTOMER_GRAPH_READ_CALLBACK_RESULTS)[number];

interface M365CustomerGraphReadCardProps {
  callbackResult?: M365CustomerGraphReadCallbackResult | null;
  callbackRefreshKey?: number;
  /** Reports load state and connection identity to the tenant section. */
  onStateChange?: (summary: M365ConsentStepSummary) => void;
  /** The tenant panel header already shows the tenant name and ID. */
  hideTenantIdentity?: boolean;
}

type Grant = {
  resourceApplicationId: string;
  appRoleId: string;
  value: string | null;
};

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
  lastVerifiedAt: string | null;
  lastErrorCode: string | null;
};

type Envelope = {
  profile: {
    id: "customer-graph-read";
    displayName: string;
    // Was the literal 2. The manifest is the source of truth; pinning a number
    // here would have to be edited on every bump.
    manifestVersion: number;
    requiredGrants: Grant[];
  };
  onboardingEnabled: boolean;
  onboardingAvailability: M365OnboardingAvailability;
  connection: Connection | null;
  syncEnabled: boolean;
  sync: SyncSummary | null;
};

type LoadState = "unavailable" | "loading" | "ready" | "error";
type ActionName = "consent" | "upgrade" | "retest" | "disconnect" | "sync";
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
  if (
    typeof value.resourceApplicationId !== "string"
    || !GUID.test(value.resourceApplicationId)
    || typeof value.appRoleId !== "string"
    || !GUID.test(value.appRoleId)
    || (value.value !== null && (
      typeof value.value !== "string"
      || value.value.length < 1
      || value.value.length > 160
    ))
  ) return null;
  return {
    resourceApplicationId: value.resourceApplicationId,
    appRoleId: value.appRoleId,
    value: value.value,
  };
}

function parseGrants(value: unknown): Grant[] | null {
  if (!Array.isArray(value) || value.length > 64) return null;
  const grants = value.map(parseGrant);
  if (grants.some((grant) => grant === null)) return null;
  const parsed = grants as Grant[];
  const unique = new Set(parsed.map((grant) => `${grant.resourceApplicationId}:${grant.appRoleId}`));
  return unique.size === parsed.length ? parsed : null;
}

const TRUSTED_PROFILE = M365_PERMISSION_PROFILES["customer-graph-read"];

function grantTuple(grant: Grant): string {
  return `${grant.resourceApplicationId.toLowerCase()}:${grant.appRoleId.toLowerCase()}:${grant.value}`;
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

function parseConnection(value: unknown): Connection | null | undefined {
  if (value === null) return null;
  const keys = [
    "id", "tenantId", "clientId", "displayName", "status", "grantHealth",
    "manifestVersion", "currentManifestVersion",
    "observedGrants", "missingGrants", "unexpectedGrants", "grantsVerifiedAt",
    "lastVerifiedAt", "lastErrorCode",
  ];
  if (!isRecord(value) || !hasExactKeys(value, keys)) return undefined;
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
    lastVerifiedAt,
    lastErrorCode: value.lastErrorCode as string | null,
  };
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

function parseCount(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function parseSyncDomain(value: unknown): SyncDomainState | null {
  if (!isRecord(value) || !hasExactKeys(value, ["domain", "status", "asOf", "truncated", "unlicensed"])) return null;
  const asOf = parseTimestamp(value.asOf);
  if (
    typeof value.domain !== "string" || !SYNC_DOMAIN_WIRE_PATTERN.test(value.domain)
    || typeof value.status !== "string" || !(SYNC_STATUSES as readonly string[]).includes(value.status)
    || asOf === undefined
    || typeof value.truncated !== "boolean"
    || typeof value.unlicensed !== "boolean"
  ) return null;
  return {
    wireDomain: value.domain,
    domain: isM365SyncDomain(value.domain) ? value.domain : null,
    status: value.status as SyncStatus,
    asOf,
    truncated: value.truncated,
    unlicensed: value.unlicensed,
  };
}

/** `null` is a legitimate value (flag off / nothing seeded); `undefined` is a parse failure. */
function parseSync(value: unknown): SyncSummary | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !hasExactKeys(value, ["lastSuccessAt", "users", "devices", "domains"])) return undefined;
  const lastSuccessAt = parseTimestamp(value.lastSuccessAt);
  const users = parseCount(value.users);
  const devices = parseCount(value.devices);
  if (
    !Array.isArray(value.domains) || value.domains.length > MAX_SYNC_DOMAINS
    || lastSuccessAt === undefined || users === undefined || devices === undefined
  ) return undefined;
  const domains = value.domains.map(parseSyncDomain);
  if (domains.some((domain) => domain === null)) return undefined;
  return { lastSuccessAt, users, devices, domains: domains as SyncDomainState[] };
}

function parseEnvelope(value: unknown): Envelope | null {
  if (!isRecord(value)) return null;
  // `onboardingAvailability` is optional on the wire (an API that predates it
  // omits it); every other key stays strictly required.
  const { onboardingAvailability: rawAvailability, ...rest } = value;
  if (!hasExactKeys(rest, [
    "profile", "onboardingEnabled", "connection", "syncEnabled", "sync",
  ])) return null;
  const onboardingAvailability = typeof value.onboardingEnabled === "boolean"
    ? parseOnboardingAvailability(rawAvailability, value.onboardingEnabled)
    : null;
  if (onboardingAvailability === null) return null;
  if (!isRecord(value.profile) || !hasExactKeys(value.profile, ["id", "displayName", "manifestVersion", "requiredGrants"])) return null;
  const grants = parseGrants(value.profile.requiredGrants);
  const connection = parseConnection(value.connection);
  const sync = parseSync(value.sync);
  if (
    value.profile.id !== "customer-graph-read"
    || typeof value.profile.displayName !== "string"
    || value.profile.manifestVersion !== TRUSTED_PROFILE.version
    || grants === null || !matchesTrustedManifest(grants)
    || typeof value.onboardingEnabled !== "boolean"
    || connection === undefined
    || typeof value.syncEnabled !== "boolean"
    || sync === undefined
  ) return null;
  return {
    profile: {
      id: "customer-graph-read",
      displayName: value.profile.displayName,
      manifestVersion: TRUSTED_PROFILE.version,
      requiredGrants: grants,
    },
    onboardingEnabled: value.onboardingEnabled,
    onboardingAvailability,
    connection,
    syncEnabled: value.syncEnabled,
    sync,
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
  if (grants.length === 0) return <p className="text-sm text-muted-foreground">{t("m365CustomerGraphRead.none")}</p>;
  return (
    <ul className="space-y-1.5 text-sm">
      {grants.map((grant) => (
        <li key={`${grant.resourceApplicationId}:${grant.appRoleId}`} data-testid={testId} className="flex min-w-0 items-start gap-2">
          <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="break-words font-medium text-foreground">
            {grant.value ?? t("m365CustomerGraphRead.grants.unknownPermission", { appRoleId: grant.appRoleId })}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function M365CustomerGraphReadCard({
  callbackResult = null,
  callbackRefreshKey = 0,
  onStateChange,
  hideTenantIdentity = false,
}: M365CustomerGraphReadCardProps) {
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
  // Keeps the connection it was opened for; an organization switch closes it.
  const [disconnectQuestion, setDisconnectQuestion] = useState<{ scope: OrgGeneration; connection: Connection } | null>(null);
  const mayWrite = can("organizations", "write");
  // A tenant belongs to the whole organization: with a limit to some sites the card shows its state and offers nothing.
  const siteLimited = useSiteLimit() === "limited" && mayWrite;
  const canWrite = mayWrite && !siteLimited;
  useCloseWhenSiteLimited(siteLimited, disconnectQuestion !== null, () => setDisconnectQuestion(null));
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
      const response = await fetchWithAuth(`/m365/connections?orgId=${target.orgId}`);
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
            () => fetchWithAuth(`/m365/connections/customer-graph-read/consent?orgId=${target.orgId}`, { method: "POST" }),
            { adminConsentUrl: "https://login.microsoftonline.com/organizations/" },
          ),
          parseSuccess: parseConsentUrl,
          errorFallback: t("m365CustomerGraphRead.actions.consentFailed"),
        });
        if (isCurrent(target)) navigateToMicrosoftLogin(url);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphRead.actions.consentFailed"));
        }
      }
    });
  }, [canWrite, data, isCurrent, orgId, perform, scope, scopedRequest, t]);

  const startUpgradeConsent = useCallback(() => {
    if (!orgId || !data?.connection || !canWrite) return;
    const target = scope;
    const connectionId = data.connection.id;
    void perform(target, "upgrade", async () => {
      try {
        const url = await runAction<string>({
          request: () => scopedRequest(
            target,
            () => fetchWithAuth(
              `/m365/connections/${connectionId}/upgrade-consent?orgId=${target.orgId}`,
              { method: "POST" },
            ),
            { adminConsentUrl: "https://login.microsoftonline.com/organizations/" },
          ),
          parseSuccess: parseConsentUrl,
          errorFallback: t("m365CustomerGraphRead.actions.upgradeFailed"),
        });
        if (isCurrent(target)) navigateToMicrosoftLogin(url);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphRead.actions.upgradeFailed"));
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
            () => fetchWithAuth(`/m365/connections/${connectionId}/retest?orgId=${target.orgId}`, { method: "POST" }),
            {},
          ),
          errorFallback: t("m365CustomerGraphRead.actions.retestFailed"),
          parseSuccess: parseRetestedConnection,
          successMessage: (result) => isCurrent(target) && retestPassed(result)
            ? t("m365CustomerGraphRead.actions.retestSucceeded")
            : "",
        });
        // The request completing is not the connection passing: the card shows the reason.
        if (isCurrent(target) && !retestPassed(retested)) {
          showToast({ type: "warning", message: t("m365CustomerGraphRead.actions.retestNeedsAttention") });
        }
        if (isCurrent(target)) await load(target);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphRead.actions.retestFailed"));
        }
      }
    });
  }, [canWrite, data, isCurrent, load, orgId, perform, scope, scopedRequest, t]);

  const syncNow = useCallback(() => {
    if (
      !orgId || !data?.connection || !canWrite || !data.syncEnabled
      || !(["active", "degraded"] as ConnectionStatus[]).includes(data.connection.status)
    ) return;
    const target = scope;
    const connectionId = data.connection.id;
    void perform(target, "sync", async () => {
      try {
        await runAction({
          request: () => scopedRequest(
            target,
            () => fetchWithAuth(`/m365/connections/${connectionId}/sync?orgId=${target.orgId}`, { method: "POST" }),
            {},
          ),
          errorFallback: t("m365CustomerGraphRead.actions.syncFailed"),
          successMessage: () => isCurrent(target)
            ? t("m365CustomerGraphRead.actions.syncSucceeded")
            : "",
        });
        if (isCurrent(target)) await load(target);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphRead.actions.syncFailed"));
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
            () => fetchWithAuth(`/m365/connections/${connectionId}/disconnect?orgId=${target.orgId}`, { method: "POST" }),
            {},
          ),
          errorFallback: t("m365CustomerGraphRead.actions.disconnectFailed"),
          successMessage: () => isCurrent(target)
            ? t("m365CustomerGraphRead.actions.disconnectSucceeded")
            : "",
        });
        if (isCurrent(target)) await load(target);
      } catch (error) {
        if (isCurrent(target)) {
          handleActionError(error, t("m365CustomerGraphRead.actions.disconnectFailed"));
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

  const reconciliationUnavailable = connection?.lastErrorCode === "grant_reconciliation_unavailable";
  const hasLastKnownGrantHealth = reconciliationUnavailable && connection.grantsVerifiedAt !== null;
  const grantHealthUnknown = reconciliationUnavailable && connection.grantsVerifiedAt === null;
  const displayedMissingGrants = grantHealthUnknown ? [] : (connection?.missingGrants ?? []);
  const displayedUnexpectedGrants = grantHealthUnknown ? [] : (connection?.unexpectedGrants ?? []);
  const observedHeading = hasLastKnownGrantHealth
    ? t("m365CustomerGraphRead.grants.lastKnownObserved")
    : t("m365CustomerGraphRead.grants.observed");
  const missingHeading = hasLastKnownGrantHealth
    ? t("m365CustomerGraphRead.grants.lastKnownMissing")
    : t("m365CustomerGraphRead.grants.missing");
  const unexpectedAlert = hasLastKnownGrantHealth
    ? t("m365CustomerGraphRead.grants.lastKnownUnexpectedAlert")
    : t("m365CustomerGraphRead.grants.unexpectedAlert");
  const canRetestConnection = connection?.status === "active" || connection?.status === "degraded";
  // A row is there from the first attempt on. The tenant is bound to it when a
  // consent is verified, and disconnecting clears it: only then is there one to renew.
  const hasStoredConsent = connection !== null && connection.tenantId !== null;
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
    // The banner below already says this, in words an administrator can act on.
    if (connection.grantHealth === "manifest-stale" && connection.lastErrorCode === "manifest_stale") {
      return null;
    }
    return isStableErrorCode(connection.lastErrorCode)
      ? t(/* i18n-dynamic */ `m365CustomerGraphRead.errors.${errorKey(connection.lastErrorCode)}`)
      : t("m365CustomerGraphRead.errors.unknown");
  }, [connection, callbackResult, canRetestConnection, t]);
  const syncChips = useMemo(() => {
    const chips: { key: string; label: string }[] = [];
    for (const entry of data?.sync?.domains ?? []) {
      const domain = entry.domain
        ? t(/* i18n-dynamic */ `m365CustomerGraphRead.sync.domains.${entry.domain}`)
        : t("m365CustomerGraphRead.sync.domains.unknown");
      if (entry.unlicensed && entry.domain) {
        // Its own sentence, not "{{domain}}: unlicensed": the actionable fact is
        // that the TENANT needs Entra ID P1, not that a sync went wrong. Only for
        // a known domain: the card cannot say which license an unknown one needs,
        // so that falls through to its status chip.
        chips.push({ key: `${entry.wireDomain}:unlicensed`, label: t("m365CustomerGraphRead.sync.chips.unlicensed") });
      } else if (entry.status === "throttled") {
        chips.push({ key: `${entry.wireDomain}:throttled`, label: t("m365CustomerGraphRead.sync.chips.throttled", { domain }) });
      } else if (entry.status === "needs_consent") {
        chips.push({ key: `${entry.wireDomain}:needs-consent`, label: t("m365CustomerGraphRead.sync.chips.needsConsent", { domain }) });
      } else if (entry.status === "error") {
        chips.push({ key: `${entry.wireDomain}:error`, label: t("m365CustomerGraphRead.sync.chips.error", { domain }) });
      } else if (entry.status === "partial" || entry.truncated) {
        chips.push({ key: `${entry.wireDomain}:partial`, label: t("m365CustomerGraphRead.sync.chips.partial", { domain }) });
      }
      // 'success' and 'never' get no chip: the summary line already says whether
      // anything has ever synced, and a chip per healthy domain is noise.
    }
    // Two domains can produce the same sentence (signin_activity and
    // signin_events both need Entra ID P1; two unrecognized domains share one
    // label). One chip per distinct sentence.
    const seen = new Set<string>();
    return chips.filter((chip) => !seen.has(chip.label) && !!seen.add(chip.label));
  }, [data, t]);
  const callbackCopy = callbackResult === "active"
    ? t("m365CustomerGraphRead.callback.active")
    : callbackResult === "degraded"
      ? t("m365CustomerGraphRead.callback.degraded")
      : callbackResult && callbackResult !== "confirm-tenant"
        ? t(/* i18n-dynamic */ `m365CustomerGraphRead.errors.${errorKey(callbackResult)}`)
        : null;
  const showConfirmTenant = callbackResult === "confirm-tenant" && !!orgId;
  const reloadAfterCancel = useCallback(() => { void load(scope); }, [load, scope]);

  // Onboarding is gated by server-side switches the org cannot change: an
  // instance-wide flag AND a per-org allowlist (`onboardingAvailability` says
  // which one is off, #9319). With nothing connected there is nothing to manage, so the
  // card collapses to its header and one neutral status line instead of a
  // permission list and a Connect button that can never be pressed.
  const instanceUnavailable = loadState === "ready" && !!data && !data.onboardingEnabled && !connection;
  const instanceUnavailableId = "customer-graph-read-instance-unavailable";

  return (
    <section
      aria-labelledby="customer-graph-read-title"
      aria-describedby={instanceUnavailable ? instanceUnavailableId : undefined}
      data-testid="m365-read-step"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <ShieldCheck aria-hidden="true" className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h3 id="customer-graph-read-title" className="text-base font-semibold text-foreground">
                <span className="font-normal text-muted-foreground">{t("m365TenantPanel.stepLabel", { number: 1 })} · </span>
                {t("m365CustomerGraphRead.stepTitle")}
              </h3>
              {!connection && (
                <span className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  {t("m365CustomerGraphRead.recommendedFirst")}
                </span>
              )}
            </div>
            <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">{t("m365CustomerGraphRead.stepDescription")}</p>
          </div>
        </div>
        {connection && (
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${statusClass(connection.status)}`}>
            <StatusIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {t(/* i18n-dynamic */ `m365CustomerGraphRead.status.${connection.status}`)}
          </span>
        )}
      </div>

      {siteLimited && <div className="mt-4"><SiteLimitNotice about="microsoft365" /></div>}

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
          apiBase="/m365/connections/customer-graph-read/consent"
          orgId={orgId}
          canWrite={canWrite}
          onCancelled={reloadAfterCancel}
          testId="m365-read-confirm-tenant"
        />
      )}

      {loadState === "unavailable" && (
        <p className="mt-6 rounded-md bg-muted p-4 text-sm text-muted-foreground">{t("m365CustomerGraphRead.selectOrganization")}</p>
      )}
      {loadState === "loading" && (
        <div className="mt-6 space-y-3" aria-label={t("m365CustomerGraphRead.loading")}>
          <div className="skeleton h-5 w-48" />
          <div className="skeleton h-4 w-full max-w-2xl" />
          <span className="sr-only">{t("m365CustomerGraphRead.loading")}</span>
        </div>
      )}
      {loadState === "error" && (
        <div role="alert" className="mt-6 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          {t("m365CustomerGraphRead.unavailable")}
        </div>
      )}

      {instanceUnavailable && (
        <p id={instanceUnavailableId} className="mt-4 text-sm text-muted-foreground">
          {data?.onboardingAvailability === "org_not_enabled"
            ? t("m365CustomerGraphRead.notEnabledForOrg")
            : t("m365CustomerGraphRead.notAvailableOnInstance")}
        </p>
      )}

      {loadState === "ready" && data && !instanceUnavailable && (
        <div className="mt-5 space-y-6">
          <div>
            <p className="text-sm text-foreground">{t("m365CustomerGraphRead.capabilities.intro")}</p>
            <ul className="mt-2 space-y-1.5 text-sm text-foreground">
              {(["users", "devices", "posture"] as const).map((key) => (
                <li key={key} className="flex items-start gap-2">
                  <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <span>{t(/* i18n-dynamic */ `m365CustomerGraphRead.capabilities.${key}`)}</span>
                </li>
              ))}
            </ul>
          </div>
          {!data.onboardingEnabled && (
            <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
              {t("m365CustomerGraphRead.onboardingUnavailable")}
            </p>
          )}
          {errorCopy && (
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">{errorCopy}</p>
          )}

          {connection?.grantHealth === "manifest-stale" && (
            <div
              role="alert"
              data-testid="m365-read-manifest-stale-banner"
              className="rounded-md border border-warning/40 bg-warning/10 p-4 text-sm text-foreground"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <p>{t("m365CustomerGraphRead.upgrade.banner")}</p>
              </div>
              {!siteLimited && <button
                type="button"
                onClick={startUpgradeConsent}
                disabled={!canWrite || action !== null}
                data-testid="m365-read-approve-new-permissions"
                className="mt-3 inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                {action === "upgrade" && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
                {t("m365CustomerGraphRead.actions.approveNewPermissions")}
              </button>}
            </div>
          )}

          {connection && (
            <div className="border-t pt-5">
              <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
                {!hideTenantIdentity && (
                  <>
                    <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphRead.tenant")}</dt><dd className="mt-1 text-sm font-medium text-foreground">{connection.displayName || t("m365CustomerGraphRead.unnamedTenant")}</dd></div>
                    <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphRead.tenantId")}</dt><dd className="mt-1 break-all font-mono text-xs text-foreground">{connection.tenantId || t("m365CustomerGraphRead.notVerified")}</dd></div>
                  </>
                )}
                <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphRead.manifest")}</dt><dd className="mt-1 text-sm text-foreground">{t("m365CustomerGraphRead.manifestVersion", { version: connection.manifestVersion })}</dd></div>
                <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphRead.grants.grantsVerifiedAt")}</dt><dd className="mt-1 text-sm text-foreground">{connection.grantsVerifiedAt ? formatDateTime(connection.grantsVerifiedAt) : t("m365CustomerGraphRead.never")}</dd></div>
                <div><dt className="text-xs font-medium text-muted-foreground">{t("m365CustomerGraphRead.lastVerifiedAt")}</dt><dd className="mt-1 text-sm text-foreground">{connection.lastVerifiedAt ? formatDateTime(connection.lastVerifiedAt) : t("m365CustomerGraphRead.never")}</dd></div>
              </dl>
            </div>
          )}

          {data.syncEnabled && data.sync && (
            <div className="border-t pt-5" data-testid="m365-sync-summary">
              <p className="text-sm text-foreground">
                {data.sync.lastSuccessAt
                  ? `${t("m365CustomerGraphRead.sync.lastSynced", {
                      relative: formatRelativeTime(data.sync.lastSuccessAt),
                    })} · ${t("m365CustomerGraphRead.sync.counts", {
                      users: data.sync.users ?? 0,
                      devices: data.sync.devices ?? 0,
                    })}`
                  : t("m365CustomerGraphRead.sync.never")}
              </p>
              {syncChips.length > 0 && (
                <ul className="mt-3 flex flex-wrap gap-2">
                  {syncChips.map((chip) => (
                    <li
                      key={chip.key}
                      data-testid="m365-sync-chip"
                      className="inline-flex items-center rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-medium text-foreground"
                    >
                      {chip.label}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <details className="group border-t pt-5" data-testid="m365-read-permissions">
            <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
              <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-open:rotate-90" />
              {t("m365CustomerGraphRead.showPermissions")}
            </summary>
            <div className="mt-3 grid gap-6 lg:grid-cols-2">
              <div>
                <h4 className="mb-3 text-sm font-semibold text-foreground">{t("m365CustomerGraphRead.grants.required")}</h4>
                <GrantList grants={data.profile.requiredGrants} testId="required-grant" />
              </div>
              {connection && (
                <div>
                  <h4 className="mb-3 text-sm font-semibold text-foreground">{observedHeading}</h4>
                  {hasLastKnownGrantHealth && (
                    <p className="mb-3 text-sm text-muted-foreground">{t("m365CustomerGraphRead.grants.lastKnownHelp")}</p>
                  )}
                  {grantHealthUnknown && (
                    <p className="mb-3 text-sm text-muted-foreground">{t("m365CustomerGraphRead.grants.unknownHelp")}</p>
                  )}
                  <GrantList grants={connection.observedGrants} />
                </div>
              )}
            </div>
          </details>

          {connection && (displayedMissingGrants.length > 0 || displayedUnexpectedGrants.length > 0) && (
            <div className="grid gap-6 border-t pt-5 lg:grid-cols-2">
              <div>
                <h4 className="mb-3 text-sm font-semibold text-foreground">{missingHeading}</h4>
                <GrantList grants={displayedMissingGrants} />
              </div>
              {displayedUnexpectedGrants.length > 0 && (
                <div role="alert" aria-label={unexpectedAlert} className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-destructive">
                  <div className="mb-3 flex items-center gap-2 font-semibold"><AlertTriangle aria-hidden="true" className="h-4 w-4" />{unexpectedAlert}</div>
                  <GrantList grants={displayedUnexpectedGrants} />
                </div>
              )}
            </div>
          )}

          {data.onboardingEnabled && !canRetestConnection && !siteLimited && (
            <M365ConsentSteps className="border-t pt-5" />
          )}

          {!siteLimited && <div className="flex flex-col gap-3 border-t pt-5 sm:flex-row sm:flex-wrap sm:items-center">
            <button type="button" onClick={startConsent} disabled={!canWrite || !data.onboardingEnabled || action !== null} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50">
              {action === "consent" && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
              {hasStoredConsent ? t("m365CustomerGraphRead.actions.reconsent") : t("m365CustomerGraphRead.actions.connectTenant")}
            </button>
            {connection && (
              <>
                {canRetestConnection && (
                  <button type="button" onClick={retest} disabled={!canWrite || action !== null} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50">
                    <RefreshCw aria-hidden="true" className={`h-4 w-4 ${action === "retest" ? "animate-spin" : ""}`} />{t("m365CustomerGraphRead.actions.retest")}
                  </button>
                )}
                {data.syncEnabled && canRetestConnection && (
                  <button type="button" onClick={syncNow} disabled={!canWrite || action !== null} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50">
                    <RefreshCcwDot aria-hidden="true" className={`h-4 w-4 ${action === "sync" ? "animate-spin" : ""}`} />{t("m365CustomerGraphRead.actions.syncNow")}
                  </button>
                )}
                <button type="button" onClick={askDisconnect} disabled={!canWrite || action !== null} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-destructive/40 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-destructive disabled:cursor-not-allowed disabled:opacity-50">
                  <Unplug aria-hidden="true" className="h-4 w-4" />{t("m365CustomerGraphRead.actions.disconnect")}
                </button>
              </>
            )}
            {!canWrite && <p className="text-sm text-muted-foreground">{t("m365CustomerGraphRead.actions.permissionRequired")}</p>}
          </div>}

          <p className="text-xs leading-5 text-muted-foreground">
            {t("m365CustomerGraphRead.microsoftConsentHelp")} {" "}
            <a href="https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-application-permissions" target="_blank" rel="noreferrer noopener" className="font-medium text-primary underline-offset-4 hover:underline">{t("m365CustomerGraphRead.microsoftConsentDocs")}</a>
          </p>
        </div>
      )}
      {disconnectQuestion?.scope === scope && (
        <ConfirmDialog
          open
          onClose={() => setDisconnectQuestion(null)}
          onConfirm={() => disconnect(disconnectQuestion.scope, disconnectQuestion.connection.id)}
          title={t("m365CustomerGraphRead.actions.disconnectTitle", {
            tenant: disconnectQuestion.connection.displayName ?? disconnectQuestion.connection.tenantId,
          })}
          message={t("m365CustomerGraphRead.actions.disconnectWarning")}
          confirmLabel={t("m365CustomerGraphRead.actions.disconnect")}
          confirmTestId="m365-read-disconnect-confirm"
          dialogTestId="m365-read-disconnect-dialog"
        />
      )}
    </section>
  );
}
