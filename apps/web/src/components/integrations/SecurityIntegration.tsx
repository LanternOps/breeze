import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Save,
  Shield,
  Unplug,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { fetchAllOrganizationsFrom } from "../../lib/fetchAllOrganizations";
import { ListFetchError } from "../../lib/fetchAllSites";
import { HttpError } from "../../lib/httpError";
import { runAction, handleActionError, mayHaveHappened, ActionError } from "../../lib/runAction";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import { CHIP_TONE } from "../shared/chipTones";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { ListPager } from "../shared/list/ListPager";
import { ListSortSelect } from "../shared/list/ListSortSelect";
import { CardField, DataCard, ResponsiveTable } from "../shared/ResponsiveTable";
import { SortableTh } from "../shared/SortableTh";
import { useListFocus } from "../shared/list/useListFocus";
import { useSortedPages } from "../settings/useSortedPages";
import { showToast } from "../shared/Toast";
import { navigateTo } from "@/lib/navigation";
import { useJwtClaims, loginPathWithNext } from "../../lib/authScope";
import { type Organization, useOrgStore } from "../../stores/orgStore";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ReadOnlyNote, useMayChange } from "../settings/PermissionFieldset";
import { IntegrationPanelHeader } from "./IntegrationPanelHeader";
import { useMappingMove, type MappedThing } from "./useMappingMove";
import { MappingOrgField, useMappingDrafts } from "./MappingOrgField";
import { useUnsavedForm } from "../settings/unsavedForms";
import { pollUntil, type SyncSnapshot } from "./pax8SyncPoll";

type Integration = {
  id: string;
  partnerId: string;
  name: string;
  managementUrl: string;
  isActive: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  createdAt: string;
  updatedAt: string;
};

type StatusSummary = {
  totalAgents: number;
  mappedDevices: number;
  infectedAgents: number;
  activeThreats: number;
  highOrCriticalThreats: number;
  pendingActions: number;
  reportedThreatCount: number;
};

// One discovered SentinelOne site (from s1_org_mappings). `provisional` rows are
// legacy name-keyed mappings awaiting the next sync to bind their real site id.
type SiteRow = {
  s1SiteId: string;
  s1SiteName: string;
  agentsCount: number;
  mappedOrgId: string | null;
  mappedOrgName: string | null;
  provisional: boolean;
};

type SaveState = {
  status: "idle" | "saving" | "saved" | "warning" | "error";
  message?: string;
};
type SyncState = {
  status: "idle" | "syncing" | "done" | "warning" | "error";
  message?: string;
};

const SAVE_MESSAGE_CLASS: Record<SaveState["status"], string> = {
  idle: "text-success-ink",
  saving: "text-success-ink",
  saved: "text-success-ink",
  warning: "text-warning-ink",
  error: "text-destructive-ink",
};

const SYNC_MESSAGE_CLASS: Record<SyncState["status"], string> = {
  idle: "text-muted-foreground",
  syncing: "text-muted-foreground",
  done: "text-success-ink",
  warning: "text-warning-ink",
  error: "text-destructive-ink",
};

const UNAUTHORIZED = () =>
  void navigateTo(loginPathWithNext(), { replace: true });

/** A failed read with what a state part needs: the status and the server's own words. */
const readFailure = (res: Response, body: unknown) =>
  Object.assign(new HttpError(res.status, res.statusText), { body });

const asThing = (site: SiteRow): MappedThing => ({
  id: site.s1SiteId,
  name: site.s1SiteName || site.s1SiteId,
  orgId: site.mappedOrgId,
  orgName: site.mappedOrgName,
});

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
  if (
    integration.lastSyncStatus === "success" ||
    integration.lastSyncStatus === "partial"
  ) {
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
        {t("securityIntegration.syncing")}
      </span>
    );
  }
  if (integration.lastSyncStatus === "error") {
    return (
      <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.danger}`}>
        <AlertTriangle className="h-3.5 w-3.5" />{" "}
        {t("securityIntegration.error")}
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}>
      <Activity className="h-3.5 w-3.5" /> {t("common:states.pending")}
    </span>
  );
}

export default function SecurityIntegration() {
  const { t } = useTranslation("integrations");
  const mayChange = useMayChange("organizations", "write", { partnerWide: true });
  const [loading, setLoading] = useState(true);
  // False until the connection was read: then nothing says whether there is one.
  const [read, setRead] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);

  const [integration, setIntegration] = useState<Integration | null>(null);
  const [mappedForOrg, setMappedForOrg] = useState(true);
  // Whether the PARTNER has a SentinelOne integration connected at all. In org
  // scope an unmapped org receives `{ data: null, mapped: false, connected: true }`
  // — `data` is null (no managementUrl/token leak) but the partner IS connected,
  // which is what distinguishes "your org isn't mapped" from "not connected yet".
  const [partnerConnected, setPartnerConnected] = useState(false);
  const [summary, setSummary] = useState<StatusSummary | null>(null);
  const [sites, setSites] = useState<SiteRow[]>([]);
  const [statusFailed, setStatusFailed] = useState(false);
  const [sitesError, setSitesError] = useState<LoadError | null>(null);
  const [integrationId, setIntegrationId] = useState<string | null>(null);
  const [orgOptions, setOrgOptions] = useState<Organization[]>([]);
  const [orgOptionsFailed, setOrgOptionsFailed] = useState(false);

  const [name, setName] = useState("");
  const [managementUrl, setManagementUrl] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  // What the form was filled with or last saved as: only a difference from it is unsaved text.
  const [kept, setKept] = useState({ name: "", managementUrl: "" });
  useUnsavedForm(name !== kept.name || managementUrl !== kept.managementUrl || apiToken !== "");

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

  // SentinelOne is configured once at the partner level and shared across
  // every organization. Whether the caller can manage that partner connection
  // is a property of the TOKEN (partner scope + partnerId claim), not of the
  // org currently selected in the header — a partner admin keeps the config +
  // mapping UI while working in a single org's context. Org-scope tokens get
  // the read-only per-org views, and only those follow the selected org: the
  // partner tab reads the same data whatever the header says.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const jwt = useJwtClaims();
  const isPartnerAdmin = jwt.status === "resolved" && jwt.claims.scope === "partner" && !!jwt.claims.partnerId;
  const orgDependency = isPartnerAdmin ? null : currentOrgId;
  const syncAbortRef = useRef<AbortController | null>(null);
  // What a running sync is compared with; a save moves its updatedAt along.
  const syncBeforeRef = useRef<SyncSnapshot | null>(null);
  // Only the newest load may write: the first one can start before the token
  // is known, for one organization instead of all.
  const loadSeq = useRef(0);
  const statusSeq = useRef(0);
  const sitesSeq = useRef(0);
  const orgsSeq = useRef(0);
  // What a save or a sync has to say stands beside its button; only a person who left the panel is told by a toast.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
      syncAbortRef.current?.abort();
    };
  }, []);

  const unmappedCount = useMemo(
    () => sites.filter((row) => !row.mappedOrgId).length,
    [sites],
  );

  const siteList = useSortedPages({
    rows: sites,
    testId: "s1-sites",
    // The address holds the tab of the page and the provider.
    inAddress: false,
    valueOf: {
      site: (site) => site.s1SiteName || site.s1SiteId,
      agents: (site) => site.agentsCount,
      org: (site) => site.mappedOrgName,
    },
  });
  const canSave =
    name.trim().length > 0 &&
    managementUrl.trim().length > 0 &&
    (apiToken.trim().length > 0 || !!integration);

  // `fill` writes the stored values into the form; every later read leaves the
  // form alone, so it cannot take away what was typed.
  const fetchIntegration = useCallback(async (fill: boolean, isLatest: () => boolean) => {
    const res = await fetchWithAuth("/s1/integration");
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw readFailure(res, json);
    if (!isLatest()) return;
    const data = (json as { data?: Integration | null }).data ?? null;
    const mapped = (json as { mapped?: boolean }).mapped !== false;
    // Partner is connected if we got the full integration object back, or the
    // org-unmapped branch flagged `connected: true`.
    const connected =
      data !== null || (json as { connected?: boolean }).connected === true;
    setMappedForOrg(mapped);
    setPartnerConnected(connected);
    setIntegration(data);
    if (data && fill) {
      setKept({ name: data.name, managementUrl: data.managementUrl });
      setName(data.name);
      setManagementUrl(data.managementUrl);
      setApiToken("");
      setShowToken(false);
    }
  }, []);

  const fetchStatus = useCallback(async () => {
    const mine = ++statusSeq.current;
    try {
      // The tab is partner-wide, so its numbers are too.
      const res = await (isPartnerAdmin
        ? fetchWithAuth("/s1/status", { orgIdOverride: null })
        : fetchWithAuth("/s1/status"));
      const json = await res.json().catch(() => ({}));
      if (mine !== statusSeq.current) return;
      if (res.status === 403) return setStatusFailed(false); // Not for this person, so nothing is missing.
      if (!res.ok) throw readFailure(res, json);
      setStatusFailed(false);
      setMappedForOrg((json as { mapped?: boolean }).mapped !== false);
      setSummary((json as { summary?: StatusSummary }).summary ?? null);
    } catch (err) {
      console.error("[SecurityIntegration] Status read failed:", err);
      if (mine === statusSeq.current) setStatusFailed(true);
    }
  }, [isPartnerAdmin]);

  /** A failed read keeps the sites it showed, and is said there. */
  const fetchSites = useCallback(async (): Promise<SiteRow[] | null> => {
    if (!isPartnerAdmin) return null;
    const mine = ++sitesSeq.current;
    try {
      const res = await fetchWithAuth("/s1/sites");
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw readFailure(res, json);
      const rows = (json as { data?: SiteRow[] }).data ?? [];
      if (mine !== sitesSeq.current) return rows;
      setSites(rows);
      setSitesError(null);
      const id = (json as { integrationId?: string }).integrationId;
      if (id) setIntegrationId(id);
      return rows;
    } catch (err) {
      if (mine === sitesSeq.current) setSitesError(loadErrorFromThrown(err));
      return null;
    }
  }, [isPartnerAdmin]);

  const fetchOrgs = useCallback(async () => {
    if (!isPartnerAdmin) return;
    const mine = ++orgsSeq.current;
    try {
      const orgs = await fetchAllOrganizationsFrom<Organization>("/orgs/organizations");
      if (mine !== orgsSeq.current) return;
      setOrgOptions(orgs);
      setOrgOptionsFailed(false);
    } catch (err) {
      const status = err instanceof ListFetchError ? err.status : "unknown";
      console.error(
        `[SecurityIntegration] Organizations fetch failed: HTTP ${status}`,
      );
      if (mine === orgsSeq.current) setOrgOptionsFailed(true);
    }
  }, [isPartnerAdmin]);

  // `quiet` reads again behind the open panel and keeps the form as it is.
  // False: the connection could not be read.
  const load = useCallback(async (quiet = false): Promise<boolean> => {
    const mine = ++loadSeq.current;
    const isLatest = () => mine === loadSeq.current;
    if (!quiet) {
      setLoading(true);
      setRead(false);
    }
    try {
      await fetchIntegration(!quiet, isLatest);
      if (!isLatest()) return true; // The newer read asks for the rest.
      setLoadError(null);
      await Promise.all([fetchStatus(), fetchSites(), fetchOrgs()]);
      if (isLatest()) setRead(true);
      return true;
    } catch (err) {
      if (isLatest()) setLoadError(loadErrorFromThrown(err));
      return false;
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [fetchIntegration, fetchStatus, fetchSites, fetchOrgs]);

  useEffect(() => {
    void load();
  }, [load, orgDependency, isPartnerAdmin]);

  const handleSave = useCallback(async () => {
    if (!isPartnerAdmin || saving) return;
    setSaving(true);
    setSaveState({ status: "saving" });
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        managementUrl: managementUrl.trim(),
        isActive: true,
      };
      if (apiToken.trim().length > 0) body.apiToken = apiToken.trim();

      const result = await runAction<{ warning?: string; data?: { updatedAt?: string } }>({
        request: () =>
          fetchWithAuth("/s1/integration", {
            method: "POST",
            body: JSON.stringify(body),
          }),
        errorFallback: t(
          "securityIntegration.failedToSaveTheSentinelOneIntegration",
        ),
        suppressErrorToast: () => shown.current,
        onUnauthorized: UNAUTHORIZED,
      });
      if (syncBeforeRef.current && result?.data?.updatedAt)
        syncBeforeRef.current.updatedAt = result.data.updatedAt;
      const message = result?.warning ?? t("securityIntegration.integrationSaved");
      setSaveState({ status: result?.warning ? "warning" : "saved", message });
      if (!shown.current) {
        showToast({ type: result?.warning ? "warning" : "success", message });
        return;
      }
      setKept({ name, managementUrl });
      setApiToken("");
      setShowToken(false);
      // Connected just now, and not read since: the form to connect would be untrue.
      if (!(await load(true)) && !integration) setRead(false);
    } catch (err) {
      const message =
        err instanceof ActionError ? err.message : t("securityIntegration.networkError");
      setSaveState({ status: "error", message });
    } finally {
      setSaving(false);
    }
  }, [isPartnerAdmin, saving, name, managementUrl, apiToken, integration, load]);

  const handleSync = useCallback(async () => {
    if (!isPartnerAdmin || syncAbortRef.current) return;
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setSyncState({ status: "syncing" });
    // undefined: the read failed; null: there is no connection.
    const read = async (): Promise<Integration | null | undefined> => {
      const res = await fetchWithAuth("/s1/integration");
      if (!res.ok) return undefined;
      return ((await res.json()) as { data?: Integration | null }).data;
    };
    const snapshot = (row: Integration): SyncSnapshot => ({
      lastSyncAt: row.lastSyncAt ?? null,
      updatedAt: row.updatedAt ?? null,
    });
    try {
      // Read before asking: a scheduled sync may have ended since the page was
      // opened, and that one must not count as the new one. When this read
      // fails, the first good one after the request is the start instead.
      const start = await read().catch(() => undefined);
      syncBeforeRef.current = start ? snapshot(start) : null;
      await runAction({
        request: () =>
          fetchWithAuth("/s1/sync", {
            method: "POST",
            body: JSON.stringify({}),
          }),
        errorFallback: t(
          "securityIntegration.failedToScheduleASentinelOneSync",
        ),
        suppressErrorToast: () => shown.current,
        onUnauthorized: UNAUTHORIZED,
      });
      if (!shown.current) {
        showToast({ type: "success", message: t("securityIntegration.syncTriggered") });
        return;
      }
      const waiting = () =>
        setSyncState({
          status: "syncing",
          message: t("securityIntegration.syncTriggered"),
        });
      waiting();
      const seen: {
        disconnected: boolean;
        ended: Integration | null;
        failed: Integration | null;
      } = { disconnected: false, ended: null, failed: null };
      await pollUntil({
        signal: controller.signal,
        check: async () => {
          const now = await read();
          if (now === undefined || controller.signal.aborted) return false;
          if (now === null) {
            seen.disconnected = true;
            return true;
          }
          const before = syncBeforeRef.current;
          if (!before) {
            syncBeforeRef.current = snapshot(now);
            return false;
          }
          const synced = (now.lastSyncAt ?? null) !== before.lastSyncAt;
          const touched = (now.updatedAt ?? null) !== before.updatedAt;
          if (now.lastSyncStatus === "error" && (synced || touched)) {
            // The server records every try and does not say which is the last,
            // so this is not the end before the wait is over.
            seen.failed = now;
            setSyncState({
              status: "syncing",
              message: now.lastSyncError
                ? t("securityIntegration.syncRetryingReason", { reason: now.lastSyncError.replace(/[.\s]+$/, "") })
                : t("securityIntegration.syncRetrying"),
            });
            return false;
          }
          if (seen.failed) {
            seen.failed = null;
            waiting();
          }
          if (synced) seen.ended = now;
          return synced;
        },
      });
      if (controller.signal.aborted) return;
      await load(true);
      if (controller.signal.aborted) return;
      const say = (status: "done" | "warning" | "error", message: string) =>
        setSyncState({ status, message });
      if (seen.disconnected) {
        say("warning", t("securityIntegration.syncNotConnected"));
      } else if (seen.ended) {
        // Only that a sync ended: a scheduled one leaves the same trace.
        const time = formatDateTime(seen.ended.lastSyncAt);
        if (seen.ended.lastSyncStatus === "partial")
          say("warning", t("securityIntegration.syncEndedPartial", { time, reason: seen.ended.lastSyncError ?? "" }));
        else say("done", t("securityIntegration.syncEnded", { time }));
      } else if (seen.failed) {
        const reason = seen.failed.lastSyncError;
        say("error", reason
          ? t("securityIntegration.syncFailedReason", { reason })
          : t("securityIntegration.syncFailed"));
      } else {
        say("warning", t("securityIntegration.syncStillRunning"));
      }
    } catch (err) {
      const message =
        err instanceof ActionError ? err.message : t("securityIntegration.networkError");
      setSyncState({ status: "error", message });
    } finally {
      if (syncAbortRef.current === controller) {
        syncAbortRef.current = null;
        syncBeforeRef.current = null;
      }
    }
  }, [isPartnerAdmin, load, t]);

  const handleDisconnect = useCallback(async () => {
    if (!isPartnerAdmin) return;
    setDisconnecting(true);
    try {
      await runAction({
        request: () => fetchWithAuth("/s1/integration", { method: "DELETE" }),
        errorFallback: t("securityIntegration.failedToDisconnect"),
        successMessage: t("securityIntegration.integrationDisconnected"),
        onUnauthorized: UNAUTHORIZED,
      });
      setDisconnectOpen(false);
      setKept({ name: "", managementUrl: "" });
      setName("");
      setManagementUrl("");
      setApiToken("");
      setShowToken(false);
      setSaveState({ status: "idle" });
      syncAbortRef.current?.abort(); // nothing left to wait for
      setSyncState({ status: "idle" });
      setIntegration(null);
      setSites([]);
      setMappingErrors(new Map());
      await load(true);
    } catch (err) {
      setDisconnectOpen(false);
      handleActionError(err, t("securityIntegration.failedToDisconnect"));
      // A 404 means it was already disconnected elsewhere: show the real state.
      void load(true);
    } finally {
      setDisconnecting(false);
    }
  }, [isPartnerAdmin, load, t]);

  const handleMap = useCallback(
    async (s1SiteId: string, orgId: string | null): Promise<boolean> => {
      if (!integrationId) return false;
      setMappingSaving((prev) => ({ ...prev, [s1SiteId]: true }));
      setMappingErrors((errors) => new Map([...errors].filter(([id]) => id !== s1SiteId)));
      setMappingSaid(null);
      const thing = sites.find((row) => row.s1SiteId === s1SiteId);
      const name = thing ? asThing(thing).name : s1SiteId;
      let failed = false;
      let inRow = false;
      try {
        await runAction({
          request: () =>
            fetchWithAuth("/s1/organizations/map", {
              method: "POST",
              body: JSON.stringify({ integrationId, s1SiteId, orgId }),
            }),
          errorFallback: t("securityIntegration.failedToMapTheSentinelOneSite"),
          // Said in its row, unless nobody would see it there.
          suppressErrorToast: () => {
            failed = true;
            return (inRow = shown.current && seenInRow.current(s1SiteId, orgId));
          },
          toastText: (message) => (failed ? `${name}: ${message}` : message),
          successMessage: orgId
            ? t("securityIntegration.siteMapped")
            : t("securityIntegration.siteUnmapped"),
          onUnauthorized: UNAUTHORIZED,
        });
        await fetchSites();
        await fetchStatus();
        return true;
      } catch (err) {
        if (inRow && err instanceof ActionError) {
          setMappingErrors((errors) => new Map([...errors, [s1SiteId, { message: err.message, orgId }]]));
          setMappingSaid({ id: s1SiteId, text: `${name}: ${err.message}` });
        }
        handleActionError(
          err,
          t("securityIntegration.failedToMapTheSentinelOneSite"),
        );
        // No clear answer: the list says whether it was changed.
        if (mayHaveHappened(err)) await fetchSites();
        return false;
      } finally {
        setMappingSaving((prev) => ({ ...prev, [s1SiteId]: false }));
      }
    },
    [integrationId, sites, fetchSites, fetchStatus],
  );

  const mappingDrafts = useMappingDrafts(sites, asThing, orgOptions);
  const mappingMove = useMappingMove({
    current: (id) => {
      const site = sites.find((row) => row.s1SiteId === id);
      return site && asThing(site);
    },
    orgName: (id) => orgOptions.find((org) => org.id === id)?.name,
    isSaving: (id) => !!mappingSaving[id],
    read: async () => (await fetchSites())?.map(asThing) ?? null,
    send: async (id, orgId) => {
      const done = await handleMap(id, orgId);
      if (done) mappingDrafts.drop(id);
      return done;
    },
    moveText: (names) => t("mappingMove.sentineloneMove", { ...names }),
    unmapText: (names) => t("mappingMove.sentineloneUnmap", { ...names }),
    testId: "s1-site",
  });
  const isChosen = (id: string, orgId: string | null) => {
    const row = sites.find((at) => at.s1SiteId === id);
    return row !== undefined && mappingDrafts.of(asThing(row)) === (orgId ?? "");
  };
  seenInRow.current = (id, orgId) => mappingMove.questionId !== id && isChosen(id, orgId);
  const mappingRef = useRef<HTMLDivElement>(null);
  useListFocus(mappingRef, t("securityIntegration.siteMapping"));

  const header = (
    <IntegrationPanelHeader
      icon={<Shield className="h-4 w-4" />}
      title={t("securityIntegration.sentineloneIntegration")}
      description={t(
        "securityIntegration.connectOnePartnerLevelSentinelOneTenantAndMap",
      )}
    />
  );

  const saveMessage = (
    <span
      role="status"
      className={`text-sm empty:sr-only ${SAVE_MESSAGE_CLASS[saveState.status]}`}
      data-testid="s1-save-message"
    >
      {saveState.message}
    </span>
  );

  if (!read) {
    return (
      <StateRegion label={t("securityIntegration.sentineloneIntegration")} className="space-y-6">
        {header}
        {/* The first save went through and the read after it did not. */}
        {saveState.message && <p>{saveMessage}</p>}
        {loadError && !loading ? (
          <LoadErrorState
            error={loadError}
            title={t("securityIntegration.failedToLoadSentinelOneIntegration")}
            onRetry={() => void load()}
            testId="s1-load-error"
          />
        ) : (
          <div
            className="flex items-center justify-center py-20"
            data-state-loading=""
            data-testid="s1-loading"
          >
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}
      </StateRegion>
    );
  }

  // A row of the mapping, in the table and on its card on a phone.
  const siteColumns = [
    { key: "site", label: t("securityIntegration.s1Site") },
    { key: "agents", label: t("securityIntegration.agents") },
    { key: "org", label: t("securityIntegration.breezeOrganization") },
  ] as const;
  const siteName = (site: SiteRow) => (
    <>
      <div className="font-medium">{site.s1SiteName || site.s1SiteId}</div>
      <div className="text-xs text-muted-foreground">
        ID {site.s1SiteId}
        {site.provisional && (
          <span className={`ml-2 inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${CHIP_TONE.warning}`}>
            {t("securityIntegration.pendingSync")}
          </span>
        )}
      </div>
    </>
  );
  /** Only while the refused organization is the choice: not after Discard, another choice, or a list that says it was done. */
  const errorOf = (row: SiteRow) => {
    const failed = mappingErrors.get(row.s1SiteId);
    return failed && isChosen(row.s1SiteId, failed.orgId) ? failed.message : undefined;
  };
  const siteOrg = (site: SiteRow, testId: string) => (
    <>
    <MappingOrgField
      thing={asThing(site)}
      organizations={orgOptions}
      placeholder={t("securityIntegration.selectOrganization")}
      drafts={{ of: mappingDrafts.of, choose: (thing, orgId) => { setMappingSaid(null); mappingDrafts.choose(thing, orgId); } }}
      mayChange={mayChange}
      busy={mappingMove.busy(site.s1SiteId)}
      onSave={(orgId) => mappingMove.ask(asThing(site), orgId)}
      testId={testId}
    />
    {errorOf(site) && (
      <p className="mt-1 text-xs text-destructive-ink" data-testid={`${testId}-error`}>{errorOf(site)}</p>
    )}
    </>
  );
  /** A search or another page can take the row away meanwhile: then it is said above the list. */
  const errorsWithoutRow = sites.filter((row) => errorOf(row) && !siteList.pageRows.includes(row));
  const siteStatus = (site: SiteRow) =>
    mappingMove.busy(site.s1SiteId) ? (
      <Loader2 className="inline h-4 w-4 animate-spin text-muted-foreground" />
    ) : site.mappedOrgId ? (
      <CheckCircle2 role="img" aria-label={t("pax8Integration.mapped")} className="inline h-4 w-4 text-success-ink" />
    ) : (
      <AlertTriangle role="img" aria-label={t("pax8Integration.unmapped")} className="inline h-4 w-4 text-warning-ink" />
    );

  return (
    <StateRegion label={t("securityIntegration.sentineloneIntegration")}>
    <div className="space-y-6" data-testid="s1-panel">
      {header}

      {loadError && (
        <ReadFailed
          variant="warning"
          message={t("connectionCard.refreshFailed", { name: "SentinelOne" })}
          onRetry={() => load(true)}
          testId="s1-refresh-failed"
        />
      )}
      {statusFailed && !loadError && (
        <ReadFailed
          variant="warning"
          message={t("securityIntegration.statusLoadFailed")}
          onRetry={fetchStatus}
          testId="s1-status-failed"
        />
      )}

      {/* Org scope, partner not connected: SentinelOne is partner-level. */}
      {!isPartnerAdmin && !partnerConnected && (
        <div
          className="rounded-xl border bg-card p-8 text-center shadow-xs"
          data-testid="s1-org-not-connected"
        >
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Unplug className="h-5 w-5" />
          </div>
          <h2 className="mt-3 text-lg font-semibold">
            {t("securityIntegration.sentineloneIsntConnectedYet")}
          </h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            {/* Org-scope audience only (partner admins always see the config
                form) — so the actionable path is their MSP admin, not a scope
                switch they can't perform. */}
            {t("securityIntegration.askAdminToConnect")}
          </p>
        </div>
      )}

      {/* Org scope, partner connected but this org isn't mapped to a site. */}
      {!isPartnerAdmin && partnerConnected && !mappedForOrg && (
        <div
          className={`rounded-md border p-4 text-sm ${CHIP_TONE.warning}`}
          data-testid="s1-org-unmapped"
        >
          {t(
            "securityIntegration.thisOrganizationIsntMappedToASentinelOneSite",
          )}
        </div>
      )}

      {/* Partner connection form */}
      {isPartnerAdmin && (
        <div
          className="rounded-xl border bg-card p-6 shadow-xs"
          data-testid="s1-connection"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">
                {t("securityIntegration.partnerConnection")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t(
                  "securityIntegration.oneManagementURLAndAPITokenCoversEvery",
                )}
              </p>
            </div>
            {syncStatusBadge(integration, t)}
          </div>

          <ReadOnlyNote allowed={mayChange} className="mt-4" />
          <fieldset disabled={!mayChange} className="m-0 min-w-0 border-0 p-0">
          <div className="mt-5 grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="s1-connection-name" className="mb-1 block text-sm font-medium">
                {t("common:labels.name")}
              </label>
              <input
                id="s1-connection-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("securityIntegration.myS1Tenant")}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
                data-testid="s1-name"
              />
            </div>
            <div>
              <label htmlFor="s1-management-url" className="mb-1 block text-sm font-medium">
                {t("securityIntegration.managementURL")}
              </label>
              <input
                id="s1-management-url"
                type="url"
                value={managementUrl}
                onChange={(e) => setManagementUrl(e.target.value)}
                placeholder="https://your-tenant.sentinelone.net"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
                data-testid="s1-management-url"
              />
            </div>
            <div className="md:col-span-2">
              <label htmlFor="s1-api-token" className="mb-1 block text-sm font-medium">
                {t("securityIntegration.apiToken")}
                {integration && (
                  <span className="ml-1 text-xs text-muted-foreground">
                    {t("securityIntegration.leaveBlankToKeepExisting")}
                  </span>
                )}
              </label>
              <div className="relative">
                <input
                  id="s1-api-token"
                  type={showToken ? "text" : "password"}
                  autoComplete="new-password"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  placeholder={
                    integration ? "••••••••••••••••" : t("securityIntegration.pasteYourApiToken")
                  }
                  className="h-10 w-full rounded-md border bg-background px-3 pr-10! text-sm pointer-coarse:pr-11! outline-hidden focus:ring-2 focus:ring-primary/30"
                  data-testid="s1-api-token"
                />
                <button
                  type="button"
                  aria-label={
                    showToken
                      ? t("securityIntegration.hideApiToken")
                      : t("securityIntegration.showApiToken")
                  }
                  onClick={() => setShowToken((value) => !value)}
                  className="absolute right-0.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:right-0 pointer-coarse:h-11 pointer-coarse:w-11"
                >
                  {showToken ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={!canSave && !saving}
              aria-disabled={saving || undefined}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              data-testid="s1-save"
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              {integration
                ? t("securityIntegration.update")
                : t("securityIntegration.saveAndConnect")}
            </button>
            {integration && (
              <button
                type="button"
                onClick={() => void handleSync()}
                aria-disabled={syncState.status === "syncing" || undefined}
                className="inline-flex h-10 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="s1-sync"
              >
                {syncState.status === "syncing" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                {t("securityIntegration.syncNow")}
              </button>
            )}
            {integration && (
              <button
                type="button"
                onClick={() => setDisconnectOpen(true)}
                className="inline-flex h-10 items-center gap-2 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive hover:bg-destructive/10"
                data-testid="s1-disconnect"
              >
                <Unplug className="h-4 w-4" />
                {t("securityIntegration.disconnect")}
              </button>
            )}
            {/* There before its text, or a screen reader may miss it. */}
            {saveMessage}
            <span
              role="status"
              className={`min-w-0 break-words text-sm empty:sr-only ${SYNC_MESSAGE_CLASS[syncState.status]}`}
              data-testid="s1-sync-message"
            >
              {syncState.message}
            </span>
          </div>
          </fieldset>
        </div>
      )}

      {/* Sync status + coverage (any scope, once connected) */}
      {integration && (
        <div className="grid gap-6 lg:grid-cols-[1fr_1fr]">
          <div
            className="rounded-xl border bg-card p-6 shadow-xs"
            data-testid="s1-sync-status"
          >
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-lg font-semibold">
                {t("securityIntegration.syncStatus")}
              </h2>
              {syncStatusBadge(integration, t)}
            </div>
            <div className="mt-4 space-y-2 text-sm">
              <div className="flex justify-between text-muted-foreground">
                <span>{t("securityIntegration.lastSync")}</span>
                <span className="text-foreground">
                  {integration.lastSyncAt
                    ? formatDateTime(integration.lastSyncAt)
                    : t("securityIntegration.never")}
                </span>
              </div>
              {integration.lastSyncError && (
                <div className={`rounded-md border p-3 text-xs ${CHIP_TONE.danger}`}>
                  {integration.lastSyncError}
                </div>
              )}
            </div>
          </div>

          {summary && (
            <div
              className="rounded-xl border bg-card p-6 shadow-xs"
              data-testid="s1-coverage"
            >
              <h2 className="text-lg font-semibold">
                {t("securityIntegration.coverage")}
              </h2>
              {isPartnerAdmin && (
                <p className="text-sm text-muted-foreground" data-testid="s1-coverage-scope">
                  {t("securityIntegration.coverageAllOrganizations")}
                </p>
              )}
              <div className="mt-4 grid grid-cols-2 gap-4">
                <Metric
                  label={t("securityIntegration.s1Agents")}
                  value={summary.totalAgents ?? 0}
                />
                <Metric
                  label={t("securityIntegration.mappedDevices")}
                  value={summary.mappedDevices ?? 0}
                />
                <Metric
                  label={t("securityIntegration.infected")}
                  value={summary.infectedAgents ?? 0}
                  warn={(summary.infectedAgents ?? 0) > 0}
                  danger
                />
                <Metric
                  label={t("securityIntegration.activeThreats")}
                  value={summary.activeThreats ?? 0}
                  warn={(summary.activeThreats ?? 0) > 0}
                  danger
                />
                <Metric
                  label={t("securityIntegration.pendingActions")}
                  value={summary.pendingActions ?? 0}
                />
                <Metric
                  // Counts threats of any status, so it is no alarm of its own.
                  label={t("securityIntegration.highCriticalIncludingResolved")}
                  value={summary.highOrCriticalThreats ?? 0}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Site → organization mapping (partner scope, once connected) */}
      {isPartnerAdmin && integration && (
        <div
          ref={mappingRef}
          className="rounded-xl border bg-card p-6 shadow-xs"
          data-testid="s1-mapping"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">
                {t("securityIntegration.siteMapping")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t(
                  "securityIntegration.mapEachSentinelOneSiteToABreezeOrganization",
                )}
              </p>
            </div>
            {unmappedCount > 0 && (
              <span className={`rounded-full border px-3 py-1 text-xs ${CHIP_TONE.warning}`}>
                {unmappedCount} {t("securityIntegration.unmapped")}
              </span>
            )}
          </div>

          {/* There before its text, or a screen reader may miss it. */}
          <p role="status" className="sr-only" data-testid="s1-mapping-said">
            {sites.some((row) => row.s1SiteId === mappingSaid?.id && errorOf(row)) ? mappingSaid?.text : null}
          </p>
          {errorsWithoutRow.length > 0 && (
            <div
              className={`mt-4 rounded-md border p-3 text-sm ${CHIP_TONE.danger}`}
              data-testid="s1-mapping-error"
            >
              {errorsWithoutRow.map((row) => <p key={row.s1SiteId}>{asThing(row).name}: {errorOf(row)}</p>)}
            </div>
          )}

          {sitesError && sites.length > 0 && (
            <div className="mt-4">
              <ReadFailed
                variant="warning"
                message={t("securityIntegration.sitesLoadFailed")}
                onRetry={async () => { await fetchSites(); }}
                testId="s1-sites-refresh-failed"
              />
            </div>
          )}
          {orgOptionsFailed && (
            <div className="mt-4">
              <ReadFailed
                variant="warning"
                message={t("connectionCard.organizationsFailed")}
                onRetry={fetchOrgs}
                testId="s1-org-options-failed"
              />
            </div>
          )}

          {sitesError && sites.length === 0 ? (
            <LoadErrorState
              size="sm"
              error={sitesError}
              title={t("securityIntegration.sitesLoadFailed")}
              onRetry={() => void fetchSites()}
              testId="s1-sites-error"
            />
          ) : sites.length === 0 ? (
            <p className="mt-4 py-6 text-sm text-muted-foreground" data-testid="s1-sites-empty">
              {t("securityIntegration.noSentinelOneSitesDiscoveredYetSaveCredentialsAnd")}
            </p>
          ) : (
          <ResponsiveTable
            className="mt-4"
            variant="flat"
            table={
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {siteColumns.map(({ key, label }) => (
                      <SortableTh key={key} {...siteList.column(key, label)} className="px-0 pb-2 pr-4 pt-0 font-semibold" />
                    ))}
                    <th className="pb-2">{t("common:labels.status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {siteList.pageRows.map((site) => (
                    <tr
                      key={site.s1SiteId}
                      data-focus-row={site.s1SiteId}
                      className="border-b last:border-0"
                      data-testid={`s1-site-${site.s1SiteId}`}
                    >
                      <td className="min-w-32 py-3 pr-4 [overflow-wrap:anywhere]">{siteName(site)}</td>
                      <td className="py-3 pr-4 text-muted-foreground">
                        {site.agentsCount}
                      </td>
                      <td className="min-w-44 py-3 pr-4">{siteOrg(site, `s1-site-map-${site.s1SiteId}`)}</td>
                      <td className="py-3">{siteStatus(site)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }
            cards={
              <>
                <ListSortSelect {...siteList.sortSelect} options={siteColumns} />
                {siteList.pageRows.map((site) => (
                  <div key={site.s1SiteId} data-testid={`s1-site-card-${site.s1SiteId}`}>
                    <DataCard rowId={site.s1SiteId}>
                      {siteName(site)}
                      <div className="mt-2 space-y-1">
                        <CardField label={t("securityIntegration.agents")}>{site.agentsCount}</CardField>
                        <CardField label={t("common:labels.status")}>{siteStatus(site)}</CardField>
                      </div>
                      <div className="mt-3">
                        <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          {t("securityIntegration.breezeOrganization")}
                        </p>
                        {siteOrg(site, `s1-site-card-map-${site.s1SiteId}`)}
                      </div>
                    </DataCard>
                  </div>
                ))}
              </>
            }
          />
          )}
          {siteList.pager && <ListPager {...siteList.pager} />}
        </div>
      )}

      <ConfirmDialog
        open={disconnectOpen}
        onClose={() => setDisconnectOpen(false)}
        onConfirm={() => void handleDisconnect()}
        title={t("securityIntegration.disconnectTitle")}
        message={t("securityIntegration.disconnectMessage")}
        confirmLabel={t("securityIntegration.disconnectConfirm")}
        variant="destructive"
        isLoading={disconnecting}
        confirmTestId="s1-disconnect-confirm"
      />
      {mappingMove.question}
    </div>
    </StateRegion>
  );
}

function Metric({
  label,
  value,
  warn = false,
  danger = false,
}: {
  label: string;
  value: number;
  warn?: boolean;
  danger?: boolean;
}) {
  const color = warn ? (danger ? "text-destructive-ink" : "text-warning-ink") : "";
  return (
    <div>
      <p className={`text-2xl font-bold ${color}`}>{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}
