import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Save,
  Search,
  Shield,
  Unplug,
  Webhook,
  X,
} from "lucide-react";
import { useJwtClaims } from "../../lib/authScope";
import { fetchWithAuth, resolveApiOrigin } from "../../stores/auth";
import { fetchAllOrganizationsFrom } from "../../lib/fetchAllOrganizations";
import { type Organization, useOrgStore } from "../../stores/orgStore";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { Trans, useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ReadOnlyNote, useMayChange } from "../settings/PermissionFieldset";
import { CHIP_TONE, SEVERITY_CHIP } from "../shared/chipTones";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { ListPager } from "../shared/list/ListPager";
import { ListSortSelect } from "../shared/list/ListSortSelect";
import { CardField, DataCard, ResponsiveTable } from "../shared/ResponsiveTable";
import { SortableTh } from "../shared/SortableTh";
import { useListFocus } from "../shared/list/useListFocus";
import { useSortedPages } from "../settings/useSortedPages";
import { ActionError, runAction, handleActionError, mayHaveHappened } from "../../lib/runAction";
import { HttpError } from "../../lib/httpError";
import { usePermissions } from "../../lib/permissions";
import { RowOrganization } from "../security/RowOrganization";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import { useMappingMove, type MappedThing } from "./useMappingMove";
import { MappingOrgField, useMappingDrafts } from "./MappingOrgField";
import { IntegrationPanelHeader } from "./IntegrationPanelHeader";
import { useUnsavedForm } from "../settings/unsavedForms";

type Integration = {
  id: string;
  partnerId: string;
  name: string;
  accountId: string | null;
  apiBaseUrl: string;
  isActive: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  lastSyncAgents: number | null;
  lastSyncIncidents: number | null;
  lastSyncOrgs: number | null;
  // Bumped on every status write (running/success/error), so the poll can detect
  // "this run wrote something new" without depending on lastSyncAt (which only
  // advances on success) or on having witnessed the best-effort 'running' write.
  updatedAt: string | null;
  hasWebhookSecret: boolean;
  hasAccountKey?: boolean;
};

// After triggering a sync we poll the integration row to a terminal state
// (running → success/error) rather than guessing with a single fixed timeout —
// the Huntress fetch alone is ~20s, so a 3s reload always showed stale state
// (#1736).
const SYNC_POLL_INTERVAL_MS = 2500;
const SYNC_POLL_MAX_MS = 120_000;
// Stop polling and report an error once this many *consecutive* status reads
// fail, rather than silently spinning to the deadline on a persistently broken
// endpoint.
const SYNC_POLL_MAX_FAILURES = 4;

type StatusSummary = {
  totalAgents: number;
  mappedAgents: number;
  unmappedAgents: number;
  offlineAgents: number;
};

type IncidentSummary = {
  open: number;
  bySeverity: { severity: string | null; count: number }[];
  byStatus: { status: string | null; count: number }[];
};

type Incident = {
  id: string;
  orgId?: string | null;
  severity: string | null;
  title: string;
  status: string;
  reportedAt: string | null;
};

type HuntressOrgMapping = {
  huntressOrgId: string;
  huntressOrgName: string | null;
  huntressOrgKey: string | null;
  huntressAccountId: string | null;
  agentsCount: number;
  incidentsCount: number;
  mappedOrgId: string | null;
  mappedOrgName: string | null;
  lastSeenAt: string | null;
};

type SaveState = {
  status: "idle" | "saving" | "saved" | "warning" | "error";
  message?: string;
};
type SyncState = {
  status: "idle" | "syncing" | "done" | "warning" | "error";
  message?: string;
};

function SeverityBadge({ severity }: { severity: string | null }) {
  const { t } = useTranslation("integrations");
  const label = severity || "unknown";
  const style = SEVERITY_CHIP[label.toLowerCase() as keyof typeof SEVERITY_CHIP] ?? CHIP_TONE.neutral;
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs capitalize ${style}`}
    >
      {t(/* i18n-dynamic */ `huntressIntegration.severity.${label.toLowerCase()}`, {
        defaultValue: label,
      })}
    </span>
  );
}

function readError(json: unknown, fallback: string): string {
  if (json && typeof json === "object" && "error" in json) {
    return String((json as { error?: unknown }).error ?? fallback);
  }
  return fallback;
}

const asThing = (row: HuntressOrgMapping): MappedThing => ({
  id: row.huntressOrgId,
  name: row.huntressOrgName || row.huntressOrgId,
  orgId: row.mappedOrgId,
  orgName: row.mappedOrgName,
});

/** A failed read with what a state part needs: the status and the server's own words. */
const readFailure = (res: Response, body: unknown) =>
  Object.assign(new HttpError(res.status, res.statusText), { body });

// "Synced 12 agents · 3 incidents · 26 orgs" from the persisted last-run counts.
function formatSyncResult(
  integration: Integration,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const parts: string[] = [];
  if (typeof integration.lastSyncAgents === "number")
    parts.push(
      t("huntressIntegration.agentCount", {
        count: integration.lastSyncAgents,
      }),
    );
  if (typeof integration.lastSyncIncidents === "number")
    parts.push(
      t("huntressIntegration.incidentCount", {
        count: integration.lastSyncIncidents,
      }),
    );
  if (typeof integration.lastSyncOrgs === "number")
    parts.push(
      t("huntressIntegration.orgCount", { count: integration.lastSyncOrgs }),
    );
  return parts.length > 0
    ? t("huntressIntegration.syncedSummary", { summary: parts.join(" · ") })
    : t("huntressIntegration.syncComplete");
}

function syncStatusBadge(
  integration: Integration | null,
  t: (key: string) => string,
) {
  if (!integration) {
    return (
      <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
        <Unplug className="h-3.5 w-3.5" />{" "}
        {t("connectionCard.notConnected")}
      </span>
    );
  }
  if (integration.lastSyncStatus === "success") {
    return (
      <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.success}`}>
        <CheckCircle2 className="h-3.5 w-3.5" /> {t("common:states.active")}
      </span>
    );
  }
  if (integration.lastSyncStatus === "running") {
    return (
      <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.warning}`}>
        <Loader2 className="h-3.5 w-3.5 animate-spin" />{" "}
        {t("huntressIntegration.syncing")}
      </span>
    );
  }
  if (integration.lastSyncStatus === "error") {
    return (
      <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.danger}`}>
        <AlertTriangle className="h-3.5 w-3.5" />{" "}
        {t("huntressIntegration.error")}
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
      <Activity className="h-3.5 w-3.5" /> {t("common:states.pending")}
    </span>
  );
}

export default function HuntressIntegration() {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write", { partnerWide: true });
  const [loading, setLoading] = useState(true);
  // False until the connection was read: then nothing says whether there is one.
  const [read, setRead] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const [integration, setIntegration] = useState<Integration | null>(null);
  const [mappedForOrg, setMappedForOrg] = useState(true);
  const [coverage, setCoverage] = useState<StatusSummary | null>(null);
  const [incidents, setIncidents] = useState<IncidentSummary | null>(null);
  const [recentIncidents, setRecentIncidents] = useState<Incident[]>([]);
  const [huntressOrgs, setHuntressOrgs] = useState<HuntressOrgMapping[]>([]);
  const [huntressOrgsError, setHuntressOrgsError] = useState<LoadError | null>(null);
  const [orgOptions, setOrgOptions] = useState<Organization[]>([]);
  const [orgOptionsFailed, setOrgOptionsFailed] = useState(false);

  const [name, setName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [accountId, setAccountId] = useState("");
  const [accountKey, setAccountKey] = useState("");
  const [showAccountKey, setShowAccountKey] = useState(false);
  const [webhookSecret, setWebhookSecret] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [showApiSecret, setShowApiSecret] = useState(false);
  const [showWebhookSecret, setShowWebhookSecret] = useState(false);
  // What the form was filled with or last saved as: only a difference from it is unsaved text.
  const [kept, setKept] = useState({ name: "", accountId: "" });
  useUnsavedForm(
    name !== kept.name || accountId !== kept.accountId || [apiKey, apiSecret, accountKey, webhookSecret].some((secret) => secret !== ""),
  );
  // Set when Breeze generates a webhook secret for the user: copy-once banner
  // stays until the user saves (which clears webhookSecret) or dismisses it.
  const [generatedSecretNotice, setGeneratedSecretNotice] = useState(false);

  const [saveState, setSaveState] = useState<SaveState>({ status: "idle" });
  /** Until the connection was read again: before that, the emptied credentials would switch the button off. */
  const [saving, setSaving] = useState(false);
  const [syncState, setSyncState] = useState<SyncState>({ status: "idle" });
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [mappingSaving, setMappingSaving] = useState<Record<string, boolean>>(
    {},
  );
  /** By what was to be mapped; two can be saved at the same time. */
  const [mappingErrors, setMappingErrors] = useState<ReadonlyMap<string, { message: string; orgId: string | null }>>(new Map());
  /** The newest failure, read out once; the visible lines are drawn again with each order, search and page. */
  const [mappingSaid, setMappingSaid] = useState<{ id: string; text: string } | null>(null);
  /** Whether a failure would be seen in the row: not under the question about it, nor without its choice. */
  const seenInRow = useRef<(id: string, orgId: string | null) => boolean>(() => false);
  const [mappingSearch, setMappingSearch] = useState("");
  const [showUnmappedOnly, setShowUnmappedOnly] = useState(false);

  // Each sync run gets a monotonic token; the poll loop bails the moment a newer
  // run starts or the component unmounts, so stale polls never clobber state.
  const syncPollRef = useRef(0);
  useEffect(
    () => () => {
      syncPollRef.current = -1;
    },
    [],
  );

  // A failed mapping stands in its row; only a person who left the panel is told by a toast.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);

  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // Token-capability gate (two-layer context model): the partner configuration
  // UI is shown to any partner-scope token, regardless of which org is selected
  // in the header, and reads the same data whatever that is. Only the views of
  // an org-scope token follow currentOrgId — it must never gate which UI renders
  // (the header selection is transient and null during pre-hydration).
  const jwt = useJwtClaims();
  const isPartnerAdmin = jwt.status === "resolved" && jwt.claims.scope === "partner" && !!jwt.claims.partnerId;
  // The incidents are those of all organizations, whatever the header shows.
  const severalOrganizations = useOrgStore((s) => s.organizations.length > 1);
  const namesOrganizations = isPartnerAdmin && severalOrganizations;
  const orgDependency = isPartnerAdmin ? null : currentOrgId;
  // GET /huntress/incidents needs devices:read; without it there is nothing to ask for.
  const { permissions, can } = usePermissions();
  // In a ref: permissions that arrive late must not read the form's values again.
  const mayReadIncidents = useRef(true);
  mayReadIncidents.current = permissions === undefined || can("devices", "read");
  // Only the newest read may write.
  const loadSeq = useRef(0);
  const numbersSeq = useRef(0);
  const mappingsSeq = useRef(0);
  const orgOptionsSeq = useRef(0);

  const hasCredentialInput =
    apiKey.trim().length > 0 || apiSecret.trim().length > 0;
  const hasCompleteCredential =
    apiKey.trim().length > 0 && apiSecret.trim().length > 0;
  const credentialPairError =
    hasCredentialInput && !hasCompleteCredential
      ? t("huntressIntegration.enterBothCredentials")
      : null;
  const canSave =
    name.trim().length > 0 &&
    (integration
      ? !hasCredentialInput || hasCompleteCredential
      : hasCompleteCredential);
  const unmappedCount = useMemo(
    () => huntressOrgs.filter((row) => !row.mappedOrgId).length,
    [huntressOrgs],
  );

  // Region-correct inbound webhook endpoint to paste into Huntress. Built from
  // the API origin (PUBLIC_API_URL, or the current page origin behind Caddy) and
  // the per-integration id used by the receiver to resolve tenancy.
  const webhookUrl = useMemo(() => {
    if (!integration) return "";
    const origin = resolveApiOrigin().replace(/\/$/, "");
    if (!origin) return "";
    return `${origin}/api/v1/huntress/webhook?integrationId=${encodeURIComponent(integration.id)}`;
  }, [integration]);

  /** After a save and a disconnect: what is typed next is hidden again. */
  const emptySecrets = () => {
    setApiKey("");
    setApiSecret("");
    setAccountKey("");
    setWebhookSecret("");
    setShowApiKey(false);
    setShowApiSecret(false);
    setShowAccountKey(false);
    setShowWebhookSecret(false);
    setGeneratedSecretNotice(false);
  };

  const handleGenerateWebhookSecret = () => {
    // 32 random bytes → 64 hex chars. Surfaced once for copy; saved encrypted.
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const secret = Array.from(bytes, (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    setWebhookSecret(secret);
    setShowWebhookSecret(true);
    setGeneratedSecretNotice(true);
  };

  const filteredOrgs = useMemo(() => {
    const q = mappingSearch.trim().toLowerCase();
    return huntressOrgs.filter((row) => {
      if (showUnmappedOnly && row.mappedOrgId) return false;
      if (!q) return true;
      return (
        (row.huntressOrgName ?? "").toLowerCase().includes(q) ||
        row.huntressOrgId.toLowerCase().includes(q) ||
        (row.huntressOrgKey ?? "").toLowerCase().includes(q) ||
        (row.mappedOrgName ?? "").toLowerCase().includes(q)
      );
    });
  }, [huntressOrgs, mappingSearch, showUnmappedOnly]);

  const mappingList = useSortedPages({
    rows: filteredOrgs,
    testId: "huntress-orgs",
    // The address holds the tab of the page and the provider.
    inAddress: false,
    valueOf: {
      huntressOrg: (row) => row.huntressOrgName || row.huntressOrgId,
      agents: (row) => row.agentsCount,
      incidents: (row) => row.incidentsCount,
      org: (row) => row.mappedOrgName,
    },
  });

  // Raw read used by both the initial load and the post-sync poll. Kept separate
  // from fetchIntegration so polling does NOT reset the credential/name form
  // fields the user may be editing.
  const fetchIntegrationData = useCallback(async (): Promise<{
    data: Integration | null;
    mapped: boolean;
  }> => {
    const res = await fetchWithAuth("/huntress/integration");
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw readFailure(res, json);
    return {
      data: (json as { data?: Integration | null }).data ?? null,
      mapped: (json as { mapped?: boolean }).mapped !== false,
    };
  }, []);

  // `fill` writes the stored values into the form; every later read leaves the
  // form alone, so it cannot take away what was typed.
  const fetchIntegration = useCallback(async (fill: boolean, isLatest: () => boolean) => {
    const { data, mapped } = await fetchIntegrationData();
    if (!isLatest()) return;
    setMappedForOrg(mapped);
    setIntegration(data);
    if (data && fill) {
      setKept({ name: data.name, accountId: data.accountId ?? "" });
      setName(data.name);
      setAccountId(data.accountId ?? "");
    }
  }, [fetchIntegrationData]);

  // Partner-wide, as the tab is; the route answers no one else.
  const fetchStatus = useCallback(async (isLatest: () => boolean) => {
    if (!isPartnerAdmin) return;
    const res = await fetchWithAuth("/huntress/status", { orgIdOverride: null });
    const json = await res.json().catch(() => ({}));
    if (res.status === 403) return; // Not for this person, so nothing is missing.
    if (!res.ok) throw readFailure(res, json);
    if (!isLatest()) return;
    setCoverage((json as { coverage?: StatusSummary }).coverage ?? null);
    setIncidents((json as { incidents?: IncidentSummary }).incidents ?? null);
  }, [isPartnerAdmin]);

  const fetchRecentIncidents = useCallback(async (isLatest: () => boolean) => {
    if (!mayReadIncidents.current) return;
    const res = await (isPartnerAdmin
      ? fetchWithAuth("/huntress/incidents?limit=5", { orgIdOverride: null })
      : fetchWithAuth("/huntress/incidents?limit=5"));
    const json = await res.json().catch(() => ({}));
    if (res.status === 403) return; // Not for this person, so nothing is missing.
    if (!res.ok) throw readFailure(res, json);
    if (isLatest()) setRecentIncidents((json as { data?: Incident[] }).data ?? []);
  }, [isPartnerAdmin]);

  /** The numbers beside the connection: a failure is said above them and costs nothing else. */
  const fetchNumbers = useCallback(async () => {
    const mine = ++numbersSeq.current;
    const isLatest = () => mine === numbersSeq.current;
    try {
      await Promise.all([fetchStatus(isLatest), fetchRecentIncidents(isLatest)]);
      if (isLatest()) setStatusFailed(false);
    } catch (err) {
      console.error("[HuntressIntegration] Failed to load status or incidents:", err);
      if (isLatest()) setStatusFailed(true);
    }
  }, [fetchStatus, fetchRecentIncidents]);

  /** Null: the list could not be read; what it showed stays, and that is said there. */
  const fetchHuntressOrgs = useCallback(async (): Promise<HuntressOrgMapping[] | null> => {
    const mine = ++mappingsSeq.current;
    try {
      const res = await fetchWithAuth("/huntress/organizations");
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw readFailure(res, json);
      const rows = (json as { data?: HuntressOrgMapping[] }).data ?? [];
      if (mine === mappingsSeq.current) {
        setHuntressOrgs(rows);
        setHuntressOrgsError(null);
      }
      return rows;
    } catch (err) {
      if (mine === mappingsSeq.current) setHuntressOrgsError(loadErrorFromThrown(err));
      return null;
    }
  }, []);

  const fetchOrgOptions = useCallback(async () => {
    const mine = ++orgOptionsSeq.current;
    try {
      const orgs = await fetchAllOrganizationsFrom<Organization>("/orgs/organizations");
      if (mine !== orgOptionsSeq.current) return;
      setOrgOptions(orgs);
      setOrgOptionsFailed(false);
    } catch (err) {
      console.error("[HuntressIntegration] Failed to load organizations:", err);
      if (mine === orgOptionsSeq.current) setOrgOptionsFailed(true);
    }
  }, []);

  const fetchMappings = useCallback(async () => {
    if (isPartnerAdmin) await Promise.all([fetchHuntressOrgs(), fetchOrgOptions()]);
  }, [isPartnerAdmin, fetchHuntressOrgs, fetchOrgOptions]);

  /**
   * `quiet` reads again behind the open card and keeps the form as it is.
   * False: the connection could not be read.
   */
  const load = useCallback(async (quiet = false): Promise<boolean> => {
    const mine = ++loadSeq.current;
    const isLatest = () => mine === loadSeq.current;
    if (!quiet) {
      setLoading(true);
      setRead(false);
      setRecentIncidents([]);
    }
    try {
      await fetchIntegration(!quiet, isLatest);
      if (!isLatest()) return true; // The newer read asks for the rest.
      setLoadError(null);
      await Promise.all([fetchNumbers(), fetchMappings()]);
      if (isLatest()) setRead(true);
      return true;
    } catch (err) {
      if (isLatest()) setLoadError(loadErrorFromThrown(err));
      return false;
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [fetchIntegration, fetchMappings, fetchNumbers]);

  useEffect(() => {
    void load();
  }, [load, orgDependency, isPartnerAdmin]);

  const handleSave = async () => {
    if (!isPartnerAdmin || saving) return;
    setSaving(true);
    setSaveState({ status: "saving" });
    try {
      if (credentialPairError) {
        setSaveState({ status: "error", message: credentialPairError });
        return;
      }
      const body: Record<string, unknown> = { name, isActive: true };
      if (hasCompleteCredential)
        body.apiKey = `${apiKey.trim()}:${apiSecret.trim()}`;
      if (accountId.trim()) body.accountId = accountId;
      if (accountKey.trim()) body.accountKey = accountKey.trim();
      if (webhookSecret.trim()) body.webhookSecret = webhookSecret;

      const res = await fetchWithAuth("/huntress/integration", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveState({
          status: "error",
          message: readError(
            json,
            t("huntressIntegration.failedToSaveStatus", {
              status: res.status,
            }),
          ),
        });
        return;
      }
      const warning = (json as { syncWarning?: string }).syncWarning;
      setSaveState({
        status: warning ? "warning" : "saved",
        message: warning ?? t("huntressIntegration.integrationSaved"),
      });
      setKept({ name, accountId });
      emptySecrets();
      // Connected just now, and not read since: the form to connect would be untrue.
      if (!(await load(true)) && !integration) setRead(false);
    } catch (err) {
      setSaveState({
        status: "error",
        message:
          err instanceof Error
            ? err.message
            : t("huntressIntegration.networkError"),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async () => {
    if (!isPartnerAdmin) return;
    setDisconnecting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/huntress/integration", { method: "DELETE" }),
        errorFallback: t("huntressIntegration.failedToDisconnect"),
        successMessage: t("huntressIntegration.integrationDisconnected"),
      });
      setDisconnectOpen(false);
      setKept({ name: "", accountId: "" });
      setName("");
      setAccountId("");
      emptySecrets();
      setSaveState({ status: "idle" });
      syncPollRef.current += 1; // nothing left to wait for
      setSyncState({ status: "idle" });
      setIntegration(null);
      setHuntressOrgs([]);
      setMappingErrors(new Map());
      await load(true);
    } catch (err) {
      setDisconnectOpen(false);
      handleActionError(err, t("huntressIntegration.failedToDisconnect"));
      // A 404 means it was already disconnected elsewhere: show the real state.
      if (err instanceof ActionError && err.status === 404) {
        syncPollRef.current += 1;
        setSyncState({ status: "idle" });
      }
      void load(true);
    } finally {
      setDisconnecting(false);
    }
  };

  const handleSync = async () => {
    if (!isPartnerAdmin || syncState.status === "syncing") return;
    // updatedAt is bumped by every status write, so "row changed since we started"
    // detects this run's terminal write regardless of whether the best-effort
    // 'running' write landed and without waiting on lastSyncAt (success-only).
    const baselineUpdatedAt = integration?.updatedAt ?? null;
    const token = ++syncPollRef.current;
    setSyncState({
      status: "syncing",
      message: t("huntressIntegration.syncQueued"),
    });

    try {
      const res = await fetchWithAuth("/huntress/sync", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (syncPollRef.current !== token) return; // disconnected or unmounted meanwhile
      if (!res.ok) {
        setSyncState({
          status: "error",
          message: readError(
            json,
            t("huntressIntegration.syncFailedStatus", { status: res.status }),
          ),
        });
        return;
      }
    } catch (err) {
      if (syncPollRef.current !== token) return;
      setSyncState({
        status: "error",
        message:
          err instanceof Error
            ? err.message
            : t("huntressIntegration.networkError"),
      });
      return;
    }

    // Resolve `data.lastSyncStatus` to the syncState the UI should show, or null
    // if the row hasn't reached a terminal write for THIS run yet (keep polling).
    const settle = (data: Integration | null): SyncState | null => {
      if (!data) return null;
      const changed = data.updatedAt !== baselineUpdatedAt;
      if (data.lastSyncStatus === "success" && changed)
        return { status: "done", message: formatSyncResult(data, t) };
      if (data.lastSyncStatus === "error" && changed)
        return {
          status: "error",
          message: data.lastSyncError ?? t("huntressIntegration.syncFailed"),
        };
      return null;
    };

    // Poll the integration row until it reaches a terminal state, so we can
    // report the actual outcome — counts on success, the error otherwise —
    // instead of a static "Sync triggered" that proves nothing (the Huntress
    // fetch alone is ~20s, and BullMQ may retry across several attempts).
    const deadline = Date.now() + SYNC_POLL_MAX_MS;
    let consecutiveFailures = 0;
    while (Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, SYNC_POLL_INTERVAL_MS),
      );
      if (syncPollRef.current !== token) return; // superseded or unmounted

      let data: Integration | null;
      try {
        ({ data } = await fetchIntegrationData());
      } catch (err) {
        // Don't silently ride a broken endpoint to the deadline: log every
        // failed read and bail with a real error after several in a row.
        consecutiveFailures += 1;
        console.warn("[HuntressIntegration] Failed to poll sync status:", err);
        if (consecutiveFailures >= SYNC_POLL_MAX_FAILURES) {
          if (syncPollRef.current !== token) return;
          setSyncState({
            status: "error",
            message: t(
              "huntressIntegration.couldNotReadSyncStatusRefreshToCheck",
            ),
          });
          return;
        }
        continue;
      }
      if (syncPollRef.current !== token) return;
      consecutiveFailures = 0;

      if (data?.lastSyncStatus === "running") {
        setSyncState({
          status: "syncing",
          message: t("huntressIntegration.syncing2"),
        });
        continue;
      }
      const settled = settle(data);
      if (settled) {
        setSyncState(settled);
        await load(true);
        return;
      }
    }

    // Deadline hit. Do one final read so we report the truth — success/error if
    // it just landed, otherwise a neutral "still running" (NOT a green "done").
    if (syncPollRef.current !== token) return;
    try {
      const { data } = await fetchIntegrationData();
      if (syncPollRef.current !== token) return;
      const settled = settle(data);
      if (settled) {
        setSyncState(settled);
        await load(true);
        return;
      }
    } catch (err) {
      console.warn("[HuntressIntegration] Final sync-status read failed:", err);
    }
    if (syncPollRef.current !== token) return;
    setSyncState({
      status: "warning",
      message: t("huntressIntegration.syncIsTakingLongerThanExpectedItWill"),
    });
    await load(true);
  };

  /** True when the mapping was changed. */
  const handleMap = async (huntressOrgId: string, orgId: string | null): Promise<boolean> => {
    if (!integration) return false;
    setMappingSaving((prev) => ({ ...prev, [huntressOrgId]: true }));
    setMappingErrors((errors) => new Map([...errors].filter(([id]) => id !== huntressOrgId)));
    setMappingSaid(null);
    const thing = huntressOrgs.find((row) => row.huntressOrgId === huntressOrgId);
    const name = thing ? asThing(thing).name : huntressOrgId;
    let failed = false;
    let inRow = false;
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/huntress/organizations/map", {
            method: "POST",
            body: JSON.stringify({
              integrationId: integration.id,
              huntressOrgId,
              orgId,
            }),
          }),
        errorFallback: t("huntressIntegration.failedToMap"),
        // Said in its row, unless nobody would see it there.
        suppressErrorToast: () => {
          failed = true;
          return (inRow = shown.current && seenInRow.current(huntressOrgId, orgId));
        },
        toastText: (message) => (failed ? `${name}: ${message}` : message),
        successMessage: orgId
          ? t("huntressIntegration.organizationMapped")
          : t("huntressIntegration.organizationUnmapped"),
      });
      await Promise.all([fetchMappings(), fetchNumbers()]);
      return true;
    } catch (err) {
      if (inRow && err instanceof ActionError) {
        setMappingErrors((errors) => new Map([...errors, [huntressOrgId, { message: err.message, orgId }]]));
        setMappingSaid({ id: huntressOrgId, text: `${name}: ${err.message}` });
      }
      handleActionError(err, t("huntressIntegration.failedToMap"));
      // No clear answer: the list says whether it was changed.
      if (mayHaveHappened(err)) await fetchHuntressOrgs();
      return false;
    } finally {
      setMappingSaving((prev) => ({ ...prev, [huntressOrgId]: false }));
    }
  };

  const mappingDrafts = useMappingDrafts(huntressOrgs, asThing, orgOptions);
  const mappingMove = useMappingMove({
    current: (id) => {
      const row = huntressOrgs.find((org) => org.huntressOrgId === id);
      return row && asThing(row);
    },
    orgName: (id) => orgOptions.find((org) => org.id === id)?.name,
    isSaving: (id) => !!mappingSaving[id],
    read: async () => (await fetchHuntressOrgs())?.map(asThing) ?? null,
    send: async (id, orgId) => {
      const done = await handleMap(id, orgId);
      if (done) mappingDrafts.drop(id);
      return done;
    },
    moveText: (names) => t("mappingMove.huntressMove", { ...names }),
    unmapText: (names) => t("mappingMove.huntressUnmap", { ...names }),
    testId: "huntress-org",
  });
  const isChosen = (id: string, orgId: string | null) => {
    const row = huntressOrgs.find((at) => at.huntressOrgId === id);
    return row !== undefined && mappingDrafts.of(asThing(row)) === (orgId ?? "");
  };
  seenInRow.current = (id, orgId) => mappingMove.questionId !== id && isChosen(id, orgId);
  const mappingRef = useRef<HTMLDivElement>(null);
  useListFocus(mappingRef, t("huntressIntegration.organizationMapping"));

  const header = (
    <IntegrationPanelHeader
      icon={<Shield className="h-4 w-4" />}
      title={t("huntressIntegration.huntressIntegration")}
      description={t(
        "huntressIntegration.connectOnePartnerLevelHuntressAccountAndMap",
      )}
    />
  );

  const saveMessage = (
    <span
      role="status"
      className={`text-sm empty:sr-only ${saveState.status === "error" ? "text-destructive-ink" : saveState.status === "warning" ? "text-warning-ink" : "text-success-ink"}`}
      data-testid="huntress-save-message"
    >
      {saveState.message}
    </span>
  );

  if (!read) {
    return (
      <StateRegion label={t("huntressIntegration.huntressIntegration")} className="space-y-6">
        {header}
        {/* The first save went through and the read after it did not. */}
        {saveState.message && <p>{saveMessage}</p>}
        {loadError && !loading ? (
          <LoadErrorState
            error={loadError}
            title={t("huntressIntegration.failedToLoadIntegration")}
            onRetry={() => void load()}
            testId="huntress-load-error"
          />
        ) : (
          <div className="flex items-center justify-center py-20" data-state-loading="">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}
      </StateRegion>
    );
  }

  // A row of the mapping, in the table and on its card on a phone.
  const mappingColumns = [
    { key: "huntressOrg", label: t("huntressIntegration.huntressOrg") },
    { key: "agents", label: t("huntressIntegration.agents") },
    { key: "incidents", label: t("huntressIntegration.incidents") },
    { key: "org", label: t("huntressIntegration.breezeOrganization") },
  ] as const;
  const mappingName = (row: HuntressOrgMapping) => (
    <>
      <div className="font-medium">{row.huntressOrgName || row.huntressOrgId}</div>
      <div className="text-xs text-muted-foreground">
        ID {row.huntressOrgId}
        {row.huntressOrgKey ? ` - ${row.huntressOrgKey}` : ""}
      </div>
    </>
  );
  /** Only while the refused organization is the choice: not after Discard, another choice, or a list that says it was done. */
  const errorOf = (row: HuntressOrgMapping) => {
    const failed = mappingErrors.get(row.huntressOrgId);
    return failed && isChosen(row.huntressOrgId, failed.orgId) ? failed.message : undefined;
  };
  const mappingOrg = (row: HuntressOrgMapping, testId: string) => (
    <>
    <MappingOrgField
      thing={asThing(row)}
      organizations={orgOptions}
      placeholder={t("huntressIntegration.selectOrganization")}
      drafts={{ of: mappingDrafts.of, choose: (thing, orgId) => { setMappingSaid(null); mappingDrafts.choose(thing, orgId); } }}
      mayChange={mayChange}
      busy={mappingMove.busy(row.huntressOrgId)}
      onSave={(orgId) => mappingMove.ask(asThing(row), orgId)}
      testId={testId}
    >
      {row.mappedOrgId && (
        <button
          type="button"
          onClick={() => mappingMove.ask(asThing(row), null)}
          aria-label={t("mappingDraft.unmapFor", { name: asThing(row).name })}
          disabled={!mayChange || mappingMove.busy(row.huntressOrgId)}
          className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
        >
          <Unplug className="h-3.5 w-3.5" />{" "}
          {t("huntressIntegration.unmap")}
        </button>
      )}
    </MappingOrgField>
    {errorOf(row) && (
      <p className="mt-1 text-xs text-destructive-ink" data-testid={`${testId}-error`}>{errorOf(row)}</p>
    )}
    </>
  );
  /** A search or another page can take the row away meanwhile: then it is said above the list. */
  const errorsWithoutRow = huntressOrgs.filter((row) => errorOf(row) && !mappingList.pageRows.includes(row));
  const mappingStatus = (row: HuntressOrgMapping) =>
    mappingMove.busy(row.huntressOrgId) ? (
      <Loader2 className="inline h-4 w-4 animate-spin text-muted-foreground" />
    ) : row.mappedOrgId ? (
      <CheckCircle2 role="img" aria-label={t("pax8Integration.mapped")} className="inline h-4 w-4 text-success-ink" />
    ) : (
      <AlertTriangle role="img" aria-label={t("pax8Integration.unmapped")} className="inline h-4 w-4 text-warning-ink" />
    );

  return (
    <StateRegion label={t("huntressIntegration.huntressIntegration")} className="space-y-6">
      {header}

      {loadError && (
        <ReadFailed
          variant="warning"
          message={t("connectionCard.refreshFailed", { name: "Huntress" })}
          onRetry={() => load(true)}
          testId="huntress-refresh-failed"
        />
      )}
      {statusFailed && !loadError && (
        <ReadFailed
          variant="warning"
          message={
            coverage || incidents || recentIncidents.length > 0
              ? t("huntressIntegration.liveStatusError")
              : t("huntressIntegration.statusLoadFailed")
          }
          onRetry={fetchNumbers}
          testId="huntress-status-failed"
        />
      )}
      {!isPartnerAdmin && !integration && mappedForOrg && (
        <div className="rounded-xl border bg-card p-8 text-center shadow-xs">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Unplug className="h-5 w-5" />
          </div>
          <h2 className="mt-3 text-lg font-semibold">
            {t("huntressIntegration.huntressIsntConnectedYet")}
          </h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            {/* Org-scope audience only (partner admins always see the config
                form) — so the actionable path is their MSP admin, not a scope
                switch they can't perform. */}
            {t("huntressIntegration.askAdminToConnect")}
          </p>
        </div>
      )}
      {!isPartnerAdmin && !mappedForOrg && (
        <div className={`rounded-md border p-4 text-sm ${CHIP_TONE.warning}`}>
          {t("huntressIntegration.thisBreezeOrganizationIsNotMappedToA")}
        </div>
      )}

      {isPartnerAdmin && (
        <div className="rounded-xl border bg-card p-6 shadow-xs">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">
                {t("huntressIntegration.partnerConnection")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("huntressIntegration.oneAPIKeyAndSecretCoversEveryHuntress")}
              </p>
            </div>
            {syncStatusBadge(integration, t)}
          </div>

          <ReadOnlyNote allowed={mayChange} className="mt-4" />
          <fieldset disabled={!mayChange} className="m-0 min-w-0 border-0 p-0">
          <div className="mt-5 grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="huntress-connection-name" className="mb-1 block text-sm font-medium">
                {t("common:labels.name")}
              </label>
              <input
                id="huntress-connection-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("huntressIntegration.partnerHuntress")}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
              />
            </div>
            <div>
              <label htmlFor="huntress-account-id" className="mb-1 block text-sm font-medium">
                {t("huntressIntegration.accountID")}
                <span className="text-xs text-muted-foreground">
                  {t("huntressIntegration.optional")}
                </span>
              </label>
              <input
                id="huntress-account-id"
                type="text"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                placeholder={t("huntressIntegration.huntressAccountID")}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
              />
            </div>
            <SecretInput
              label={t("huntressIntegration.deploymentAccountKey")}
              hint={
                integration?.hasAccountKey
                  ? t("huntressIntegration.savedLeaveBlank")
                  : t("huntressIntegration.accountKeyRequired")
              }
              value={accountKey}
              onChange={setAccountKey}
              visible={showAccountKey}
              onToggle={() => setShowAccountKey((value) => !value)}
              placeholder={
                integration?.hasAccountKey
                  ? "************"
                  : t("huntressIntegration.accountKeyPlaceholder")
              }
            />
            <SecretInput
              label={t("huntressIntegration.apiKey")}
              value={apiKey}
              onChange={setApiKey}
              visible={showApiKey}
              onToggle={() => setShowApiKey((value) => !value)}
              placeholder={integration ? "hk_************" : "hk_..."}
            />
            <SecretInput
              label={t("huntressIntegration.apiSecret")}
              hint={
                integration
                  ? t("huntressIntegration.leaveCredentialsBlank")
                  : undefined
              }
              value={apiSecret}
              onChange={setApiSecret}
              visible={showApiSecret}
              onToggle={() => setShowApiSecret((value) => !value)}
              placeholder={integration ? "hs_************" : "hs_..."}
            />
            <div className="md:col-span-2">
              <p className="text-xs text-muted-foreground">
                {t("huntressIntegration.copyTheAPIKeyAndAPISecretFrom")}
              </p>
              {credentialPairError && (
                <p className="mt-1 text-xs text-destructive-ink">
                  {credentialPairError}
                </p>
              )}
            </div>
            <div className="md:col-span-2">
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <SecretInput
                    label={t("huntressIntegration.webhookSecret")}
                    hint={
                      integration?.hasWebhookSecret
                        ? t("huntressIntegration.leaveBlankToKeepExisting")
                        : t("huntressIntegration.webhookSecretHint")
                    }
                    value={webhookSecret}
                    onChange={(value) => {
                      setWebhookSecret(value);
                      if (generatedSecretNotice)
                        setGeneratedSecretNotice(false);
                    }}
                    visible={showWebhookSecret}
                    onToggle={() => setShowWebhookSecret((value) => !value)}
                    placeholder={
                      integration?.hasWebhookSecret
                        ? "************"
                        : t("huntressIntegration.webhookSecretPlaceholder")
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={handleGenerateWebhookSecret}
                  className="inline-flex h-10 shrink-0 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
                >
                  <RefreshCw className="h-4 w-4" />{" "}
                  {t("huntressIntegration.generate")}
                </button>
              </div>
              {generatedSecretNotice && (
                <div className={`mt-2 rounded-md border p-3 text-xs ${CHIP_TONE.warning}`}>
                  <p className="font-medium">
                    {t(
                      "huntressIntegration.copyThisWebhookSecretNowThenClickUpdate",
                    )}
                  </p>
                  <p className="mt-1">
                    {t(
                      "huntressIntegration.pasteTheSameValueIntoHuntresssWebhookConfiguration",
                    )}
                  </p>
                  <CopyButton
                    value={webhookSecret}
                    label={t("huntressIntegration.copySecret")}
                    className="mt-2"
                  />
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleSave}
              disabled={!canSave && !saving}
              aria-disabled={saving || undefined}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              {integration
                ? t("huntressIntegration.update")
                : t("huntressIntegration.saveAndConnect")}
            </button>
            {integration && (
              <button
                type="button"
                onClick={handleSync}
                aria-disabled={syncState.status === "syncing" || undefined}
                className="inline-flex h-10 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {syncState.status === "syncing" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                {t("huntressIntegration.syncNow")}
              </button>
            )}
            {integration && (
              <button
                type="button"
                onClick={() => setDisconnectOpen(true)}
                className="inline-flex h-10 items-center gap-2 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive hover:bg-destructive/10"
                data-testid="huntress-disconnect"
              >
                <Unplug className="h-4 w-4" />
                {t("huntressIntegration.disconnect")}
              </button>
            )}
            {/* There before its text, or a screen reader may miss it. */}
            {saveMessage}
            <span
              role="status"
              className={`text-sm empty:sr-only ${syncState.status === "error" ? "text-destructive-ink" : syncState.status === "warning" ? "text-warning-ink" : "text-success-ink"}`}
              data-testid="huntress-sync-message"
            >
              {syncState.message}
            </span>
          </div>
          </fieldset>
        </div>
      )}

      {isPartnerAdmin && integration && (
        <div className="rounded-xl border bg-card p-6 shadow-xs">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Webhook className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-lg font-semibold">
                {t("huntressIntegration.inboundWebhookPushFromHuntress")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("huntressIntegration.pasteThisEndpointIntoHuntressSoItCan")}
              </p>
            </div>
          </div>

          <div className="mt-4">
            <label className="mb-1 block text-sm font-medium">
              {t("huntressIntegration.webhookURL")}
            </label>
            {webhookUrl ? (
              <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2">
                <code
                  className="flex-1 truncate font-mono text-xs"
                  title={webhookUrl}
                >
                  {webhookUrl}
                </code>
                <CopyButton
                  value={webhookUrl}
                  label={t("common:actions.copy")}
                  className="shrink-0"
                />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("huntressIntegration.resolvingWebhookURL")}
              </p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">
              {t("huntressIntegration.the")}
              <code className="font-mono">integrationId</code>{" "}
              {t(
                "huntressIntegration.queryParameterTellsBreezeWhichPartnerTheEvents",
              )}
            </p>
          </div>

          {!integration.hasWebhookSecret && (
            <div className={`mt-3 flex items-start gap-2 rounded-md border p-3 text-xs ${CHIP_TONE.warning}`}>
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {t("huntressIntegration.noWebhookSecretIsSetYetGenerateOr")}
              </span>
            </div>
          )}

          <div className="mt-4 rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              {t("huntressIntegration.webhookVerificationHeading")}
            </p>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              <li>
                <Trans
                  i18nKey="huntressIntegration.webhookVerificationSecret"
                  t={t}
                  components={{ code: <code className="font-mono" /> }}
                />
              </li>
              <li>
                <Trans
                  i18nKey="huntressIntegration.webhookVerificationHeaders"
                  t={t}
                  components={{ code: <code className="font-mono" /> }}
                />
              </li>
              <li>{t("huntressIntegration.webhookVerificationSendTest")}</li>
              <li>
                {t("common:labels.optional")}
                <code className="font-mono">x-huntress-account-id</code> /{" "}
                <code className="font-mono">x-huntress-integration-id</code>{" "}
                {t("huntressIntegration.headersAreAlsoAcceptedInPlaceOfThe")}
              </li>
            </ul>
          </div>
        </div>
      )}

      {integration && (
        <div className="grid gap-6 lg:grid-cols-[1fr_1fr]">
          <div className="rounded-xl border bg-card p-6 shadow-xs">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-lg font-semibold">
                {t("huntressIntegration.syncStatus")}
              </h2>
              {syncStatusBadge(integration, t)}
            </div>
            <div className="mt-4 space-y-2 text-sm">
              <div className="flex justify-between text-muted-foreground">
                <span>{t("huntressIntegration.lastSync")}</span>
                <span className="text-foreground">
                  {integration.lastSyncAt
                    ? formatDateTime(integration.lastSyncAt)
                    : t("huntressIntegration.never")}
                </span>
              </div>
              {integration.lastSyncStatus === "success" && (
                <div className="flex justify-between text-muted-foreground">
                  <span>{t("huntressIntegration.lastResult")}</span>
                  <span className="text-foreground">
                    {formatSyncResult(integration, t)}
                  </span>
                </div>
              )}
              {integration.lastSyncStatus === "error" &&
                integration.lastSyncError && (
                  <div className={`rounded-md border p-3 text-xs ${CHIP_TONE.danger}`}>
                    <span className="font-medium">
                      {t("huntressIntegration.lastSyncFailed")}
                    </span>{" "}
                    {integration.lastSyncError}
                  </div>
                )}
            </div>
          </div>

          {(coverage || incidents) && (
          <div className="rounded-xl border bg-card p-6 shadow-xs">
            <h2 className="text-lg font-semibold">
              {t("huntressIntegration.coverage")}
            </h2>
            <p className="text-sm text-muted-foreground" data-testid="huntress-coverage-scope">
              {t("huntressIntegration.coverageAllOrganizations")}
            </p>
            {coverage && (
              <div className="mt-4 grid grid-cols-2 gap-4">
                <Metric
                  label={t("huntressIntegration.totalAgents")}
                  value={coverage.totalAgents}
                />
                <Metric
                  label={t("huntressIntegration.mappedDevices")}
                  value={coverage.mappedAgents}
                />
                <Metric
                  label={t("huntressIntegration.unmappedDevices")}
                  value={coverage.unmappedAgents}
                  warn={coverage.unmappedAgents > 0}
                />
                <Metric
                  label={t("huntressIntegration.offlineAgents")}
                  value={coverage.offlineAgents}
                />
              </div>
            )}
            {incidents && (
              <div className="mt-4 space-y-2">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">
                    {t("huntressIntegration.openIncidents")}
                  </span>
                  <span
                    className={`font-semibold ${incidents.open > 0 ? "text-destructive-ink" : ""}`}
                  >
                    {incidents.open}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {incidents.bySeverity.map((row) => (
                    <span
                      key={row.severity ?? "unknown"}
                      className="text-xs text-muted-foreground"
                    >
                      <SeverityBadge severity={row.severity} /> {row.count}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
          )}
        </div>
      )}

      {isPartnerAdmin && integration && (
        <div ref={mappingRef} className="rounded-xl border bg-card p-6 shadow-xs">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">
                {t("huntressIntegration.organizationMapping")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t(
                  "huntressIntegration.unmappedHuntressOrganizationsStayQuarantinedUntilAssignedTo",
                )}
              </p>
            </div>
            {unmappedCount > 0 && (
              <span className={`rounded-full border px-3 py-1 text-xs ${CHIP_TONE.warning}`}>
                {unmappedCount} {t("huntressIntegration.unmapped")}
              </span>
            )}
          </div>
          {/* There before its text, or a screen reader may miss it. */}
          <p role="status" className="sr-only" data-testid="huntress-mapping-said">
            {huntressOrgs.some((row) => row.huntressOrgId === mappingSaid?.id && errorOf(row)) ? mappingSaid?.text : null}
          </p>
          {errorsWithoutRow.length > 0 && (
            <div className={`mt-4 rounded-md border p-3 text-sm ${CHIP_TONE.danger}`} data-testid="huntress-mapping-error">
              {errorsWithoutRow.map((row) => <p key={row.huntressOrgId}>{asThing(row).name}: {errorOf(row)}</p>)}
            </div>
          )}

          {huntressOrgsError && huntressOrgs.length > 0 && (
            <div className="mt-4">
              <ReadFailed
                variant="warning"
                message={t("huntressIntegration.organizationsLoadFailed")}
                onRetry={async () => { await fetchHuntressOrgs(); }}
                testId="huntress-orgs-refresh-failed"
              />
            </div>
          )}
          {orgOptionsFailed && (
            <div className="mt-4">
              <ReadFailed
                variant="warning"
                message={t("connectionCard.organizationsFailed")}
                onRetry={fetchOrgOptions}
                testId="huntress-org-options-failed"
              />
            </div>
          )}

          {huntressOrgs.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={mappingSearch}
                  onChange={(event) => {
                    setMappingSearch(event.target.value);
                    mappingList.resetPage();
                  }}
                  placeholder={t(
                    "huntressIntegration.searchHuntressOrBreezeOrganizations",
                  )}
                  aria-label={t(
                    "huntressIntegration.searchHuntressOrBreezeOrganizations",
                  )}
                  className="h-9 w-full rounded-md border bg-background pl-9 pr-8! text-sm pointer-coarse:pr-11! outline-hidden focus:ring-2 focus:ring-primary/30"
                />
                {mappingSearch && (
                  <button
                    type="button"
                    aria-label={t("huntressIntegration.clearSearch")}
                    onClick={() => {
                      setMappingSearch("");
                      mappingList.resetPage();
                    }}
                    className="absolute right-0.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:right-0 pointer-coarse:h-11 pointer-coarse:w-11"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                <input
                  type="checkbox"
                  checked={showUnmappedOnly}
                  onChange={(event) => {
                    setShowUnmappedOnly(event.target.checked);
                    mappingList.resetPage();
                  }}
                  className="h-4 w-4 rounded border-input"
                />
                {t("huntressIntegration.unmappedOnly")}
              </label>
            </div>
          )}

          {huntressOrgsError && huntressOrgs.length === 0 ? (
            <LoadErrorState
              size="sm"
              error={huntressOrgsError}
              title={t("huntressIntegration.organizationsLoadFailed")}
              onRetry={() => void fetchHuntressOrgs()}
              testId="huntress-orgs-error"
            />
          ) : filteredOrgs.length === 0 ? (
            <p className="mt-4 py-6 text-sm text-muted-foreground">
              {huntressOrgs.length === 0
                ? t("huntressIntegration.noHuntressOrganizationsDiscoveredYetSaveCredentialsAnd")
                : t("huntressIntegration.noOrganizationsMatchTheCurrentFilter")}
            </p>
          ) : (
          <ResponsiveTable
            className="mt-4"
            variant="flat"
            table={
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs font-semibold uppercase text-muted-foreground">
                    {mappingColumns.map(({ key, label }) => (
                      <SortableTh key={key} {...mappingList.column(key, label)} className="px-0 pb-2 pr-4 pt-0 font-semibold" />
                    ))}
                    <th className="pb-2">{t("common:labels.status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {mappingList.pageRows.map((row) => (
                    <tr
                      key={row.huntressOrgId}
                      data-focus-row={row.huntressOrgId}
                      className="border-b last:border-0"
                    >
                      <td className="min-w-32 py-3 pr-4 [overflow-wrap:anywhere]">{mappingName(row)}</td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {row.agentsCount}
                      </td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {row.incidentsCount}
                      </td>
                      <td className="min-w-44 py-3 pr-4">{mappingOrg(row, `huntress-org-map-${row.huntressOrgId}`)}</td>
                      <td className="py-3">{mappingStatus(row)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }
            cards={
              <>
                <ListSortSelect {...mappingList.sortSelect} options={mappingColumns} />
                {mappingList.pageRows.map((row) => (
                  <div key={row.huntressOrgId} data-testid={`huntress-org-card-${row.huntressOrgId}`}>
                    <DataCard rowId={row.huntressOrgId}>
                      {mappingName(row)}
                      <div className="mt-2 space-y-1">
                        <CardField label={t("huntressIntegration.agents")}>{row.agentsCount}</CardField>
                        <CardField label={t("huntressIntegration.incidents")}>{row.incidentsCount}</CardField>
                        <CardField label={t("common:labels.status")}>{mappingStatus(row)}</CardField>
                      </div>
                      <div className="mt-3">
                        <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          {t("huntressIntegration.breezeOrganization")}
                        </p>
                        {mappingOrg(row, `huntress-org-card-map-${row.huntressOrgId}`)}
                      </div>
                    </DataCard>
                  </div>
                ))}
              </>
            }
          />
          )}

          {mappingList.pager && <ListPager {...mappingList.pager} />}
        </div>
      )}

      {integration && recentIncidents.length > 0 && (
        <div className="rounded-xl border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">
            {t("huntressIntegration.recentIncidents")}
          </h2>
          <div className="mt-4 space-y-3">
            {recentIncidents.map((incident) => (
              <div
                key={incident.id}
                className="flex items-center justify-between gap-4 border-b pb-3 last:border-0 last:pb-0"
              >
                <div>
                  <div className="font-medium">{incident.title}</div>
                  <div className="text-xs text-muted-foreground">
                    {incident.reportedAt
                      ? formatDateTime(incident.reportedAt)
                      : t("huntressIntegration.unknownTime")}{" "}
                    -{" "}
                    {t(/* i18n-dynamic */ `huntressIntegration.incidentStatus.${incident.status}`, {
                      defaultValue: incident.status,
                    })}
                  </div>
                  {namesOrganizations && (
                    <div className="text-xs" data-testid={`huntress-incident-org-${incident.id}`}>
                      <RowOrganization orgId={incident.orgId} />
                    </div>
                  )}
                </div>
                <SeverityBadge severity={incident.severity} />
              </div>
            ))}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={disconnectOpen}
        onClose={() => setDisconnectOpen(false)}
        onConfirm={() => void handleDisconnect()}
        title={t("huntressIntegration.disconnectTitle")}
        message={t("huntressIntegration.disconnectMessage")}
        confirmLabel={t("huntressIntegration.disconnectConfirm")}
        variant="destructive"
        isLoading={disconnecting}
        confirmTestId="huntress-disconnect-confirm"
      />
      {mappingMove.question}
    </StateRegion>
  );
}

function SecretInput(props: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  visible: boolean;
  onToggle: () => void;
  placeholder: string;
}) {
  const { t } = useTranslation("integrations");
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">
        {props.label}
        {props.hint && (
          <span className="ml-1 text-xs text-muted-foreground">
            ({props.hint})
          </span>
        )}
      </label>
      <div className="relative">
        <input
          id={id}
          type={props.visible ? "text" : "password"}
          autoComplete="new-password"
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder={props.placeholder}
          className="h-10 w-full rounded-md border bg-background px-3 pr-10! text-sm pointer-coarse:pr-11! outline-hidden focus:ring-2 focus:ring-primary/30"
        />
        <button
          type="button"
          aria-label={
            props.visible
              ? t("huntressIntegration.hideSecret", { label: props.label })
              : t("huntressIntegration.showSecret", { label: props.label })
          }
          onClick={props.onToggle}
          className="absolute right-0.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:right-0 pointer-coarse:h-11 pointer-coarse:w-11"
        >
          {props.visible ? (
            <EyeOff className="h-4 w-4" />
          ) : (
            <Eye className="h-4 w-4" />
          )}
        </button>
      </div>
    </div>
  );
}

function CopyButton({
  value,
  label = "Copy",
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const { t } = useTranslation("integrations");
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked (insecure context / permissions); the value is still
      // selectable in the adjacent field, so fail quietly rather than toast.
    }
  };
  return (
    <button
      type="button"
      onClick={onCopy}
      disabled={!value}
      className={`inline-flex items-center gap-1.5 rounded-md border bg-background px-3 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60 ${className ?? ""}`}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-success-ink" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
      {copied
        ? t("common:states.copied")
        : label === "Copy"
          ? t("common:actions.copy")
          : label}
    </button>
  );
}

function Metric({
  label,
  value,
  warn = false,
}: {
  label: string;
  value: number;
  warn?: boolean;
}) {
  return (
    <div>
      <p className={`text-2xl font-bold ${warn ? "text-warning-ink" : ""}`}>
        {value}
      </p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}
