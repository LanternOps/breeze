// State + data hook for the UniFi integration panel, split out of
// UnifiIntegration.tsx (#2382). Owns status, hosts, orgs/sites, collectors,
// controllers, and telemetry state plus the fetch/handlers — verbatim moves,
// no behavior change.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchWithAuth } from "../../../stores/auth";
import { fetchAllSites, ListFetchError } from "../../../lib/fetchAllSites";
import { fetchAllOrganizationsFrom } from "../../../lib/fetchAllOrganizations";
import { runAction, handleActionError, ActionError } from "../../../lib/runAction";
import { showToast } from "../../shared/Toast";
import { pollUntil } from "../pax8SyncPoll";
import { navigateTo } from "@/lib/navigation";
import { loginPathWithNext, useJwtClaims } from "../../../lib/authScope";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import {
  computeRemoveMappingIds,
  defaultControllerSiteId,
  groupSitesByOrg,
  loadAgentDevices,
} from "./unifiHelpers";
import {
  parseHostsResponse,
  rejectedKeyLabels,
  parseSyncRuns,
  parseUnifiStatus,
} from "./unifiParsers";
import {
  mapKey,
  type AgentDevice,
  type BreezeSiteOption,
  type CollectorDraft,
  type ControllerDraft,
  type ControllerSite,
  type OrgOption,
  type SavedMapping,
  type SiteGroup,
  type SyncRun,
  type TelemetryClient,
  type TelemetryDevice,
  type UnifiCollector,
  type HostKeyOutcome,
  type UnifiConnectionType,
  type UnifiHostOption,
  type UnifiSiteSuggestion,
  type UnifiStatus,
} from "./unifiTypes";

/**
 * The UniFi panel is partner-wide ("applies to every organization you
 * manage"), so its site / organization / agent pickers must not be narrowed to
 * the org switcher's org (#11604). `orgIdOverride: null` stops `fetchWithAuth`
 * injecting the ambient `?orgId=`; the API still scopes the result to the orgs
 * the caller can access, so this only stops the web narrowing further.
 */
const PARTNER_WIDE_READ = { orgIdOverride: null } as const;

/**
 * Loads EVERY site (#6412 — `limit=500` still clamped to the server's 100-row
 * ceiling) and wraps the result in a Response-shaped object so it drops
 * straight into the existing `Promise.all([...fetchWithAuth(...)])` 401 /
 * per-section-failure handling below without restructuring it.
 */
async function fetchAllSitesAsResponse(): Promise<Pick<Response, "status" | "ok" | "json">> {
  try {
    const sites = await fetchAllSites<BreezeSiteOption>("/orgs/sites", PARTNER_WIDE_READ);
    return { status: 200, ok: true, json: async () => ({ data: sites }) };
  } catch (err) {
    const status = err instanceof ListFetchError ? err.status : 500;
    return { status, ok: false, json: async () => ({}) };
  }
}

/**
 * Loads EVERY organization (#6412) and wraps the result in the same
 * Response-shaped object as {@link fetchAllSitesAsResponse}, so it drops
 * straight into the existing `Promise.all([...fetchWithAuth(...)])` 401 /
 * per-section-failure handling below without restructuring it.
 */
async function fetchAllOrganizationsAsResponse(): Promise<Pick<Response, "status" | "ok" | "json">> {
  try {
    const orgs = await fetchAllOrganizationsFrom<OrgOption>("/orgs/organizations", PARTNER_WIDE_READ);
    return { status: 200, ok: true, json: async () => ({ data: orgs }) };
  } catch (err) {
    const status = err instanceof ListFetchError ? err.status : 500;
    return { status, ok: false, json: async () => ({}) };
  }
}

const emptyControllerDraft: ControllerDraft = {
  controllerUrl: "",
  collectorDeviceId: "",
  siteId: "",
  apiKey: "",
};

export function useUnifiIntegration() {
  const { t } = useTranslation("integrations");
  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === "resolved" && jwt.claims.scope === "organization";

  const [status, setStatus] = useState<UnifiStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  // Not-connected screen: choose between a UniFi cloud account (Site Manager API
  // key) vs a self-hosted controller polled by an on-network Breeze agent. Cloud
  // is the default.
  const [connectMode, setConnectMode] = useState<UnifiConnectionType>("cloud");
  const [accountLabel, setAccountLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const syncAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => syncAbortRef.current?.abort(), []);

  // Site-mapping + sync-history state (only loaded once connected).
  const [hosts, setHosts] = useState<UnifiHostOption[] | null>(null);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [hostsError, setHostsError] = useState<string | null>(null);
  // Labels of the keys UniFi rejected when every key failed to authenticate.
  const [hostsRejectedKeys, setHostsRejectedKeys] = useState<string[]>([]);
  // False when a key failed during the last GET /unifi/hosts, so the list may
  // be short (#11808). Per-key outcomes drive the "via <label>" chips.
  const [hostsComplete, setHostsComplete] = useState(true);
  const [hostKeys, setHostKeys] = useState<HostKeyOutcome[]>([]);
  // Name-match suggestions for the unmapped live sites (same vein as the Pax8
  // company chips), keyed by mapKey(host, site). Empty when the API is older
  // or nothing matched.
  const [siteSuggestions, setSiteSuggestions] = useState<ReadonlyMap<string, UnifiSiteSuggestion>>(new Map());
  // {unmapped, suggested} counts for the card's summary line; null when the
  // API is older or the read failed.
  const [hostsSummary, setHostsSummary] = useState<{ unmapped: number; suggested: number } | null>(null);
  const [savedMappings, setSavedMappings] = useState<SavedMapping[]>([]);
  // `error` = the stored mappings were not read, so the pickers would show
  // "Not mapped" for mapped sites: the card then draws no picker and no Save.
  const [mappingsState, setMappingsState] = useState<"loading" | "ready" | "error">("loading");
  const [breezeSites, setBreezeSites] = useState<BreezeSiteOption[]>([]);
  const [orgs, setOrgs] = useState<OrgOption[]>([]);
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [savingMappings, setSavingMappings] = useState(false);
  const [syncRuns, setSyncRuns] = useState<SyncRun[]>([]);

  // Deep-telemetry collector state.
  const [collectors, setCollectors] = useState<Record<string, UnifiCollector>>(
    {},
  );
  const [agents, setAgents] = useState<AgentDevice[]>([]);
  // True only when the device walk hit its safety ceiling, so the agent the
  // operator is looking for may genuinely not be in the list.
  const [agentsTruncated, setAgentsTruncated] = useState(false);
  // device_status values are already translated in the `devices` namespace for
  // every locale — reuse them rather than duplicating the enum here.
  const translateDeviceStatus = useCallback(
    (deviceStatus: string) =>
      t(
        /* i18n-dynamic */ `devices:deviceList.statuses.full.${deviceStatus}`,
        // An enum value we don't have copy for renders as itself, never as a
        // raw i18n key.
        { defaultValue: deviceStatus },
      ),
    [t],
  );
  const [collectorDrafts, setCollectorDrafts] = useState<
    Record<string, CollectorDraft>
  >({});
  const [savingCollector, setSavingCollector] = useState<string | null>(null);
  const [removingCollector, setRemovingCollector] = useState<string | null>(null);

  // Self-hosted controller state (Task D2): registered controllers, agent-discovered
  // local sites to map, and the registration form draft.
  const [selfHostedCollectors, setSelfHostedCollectors] = useState<
    UnifiCollector[]
  >([]);
  const [controllerSites, setControllerSites] = useState<
    ControllerSite[] | null
  >(null);
  const [controllerDraft, setControllerDraft] =
    useState<ControllerDraft>(emptyControllerDraft);
  const [registeringController, setRegisteringController] = useState(false);
  const [savingControllerMappings, setSavingControllerMappings] =
    useState(false);
  // Telemetry viewer state.
  const [telemetrySite, setTelemetrySite] = useState<string>("");
  const telemetrySiteRef = useRef("");
  const [telemetry, setTelemetry] = useState<{
    devices: TelemetryDevice[];
    clients: TelemetryClient[];
  } | null>(null);
  const [telemetryLoading, setTelemetryLoading] = useState(false);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  // Monotonic id so a slow telemetry request can't overwrite a newer one's result.
  const telemetryReqId = useRef(0);
  // Surfaced when the connected-panel detail fetches (sites/orgs/mappings/etc.) fail.
  const [detailsError, setDetailsError] = useState<string | null>(null);

  const onUnauthorized = useCallback(() => {
    navigateTo(loginPathWithNext());
  }, []);

  // Breeze sites grouped by organization, for the <optgroup> picker.
  const sitesByOrg = useMemo<SiteGroup[]>(() => {
    return groupSitesByOrg(
      breezeSites,
      orgs,
      t("unifiIntegration.organization"),
    );
  }, [breezeSites, orgs]);

  const fetchStatus = useCallback(async () => {
    const res = await fetchWithAuth("/unifi");
    if (res.status === 401) {
      onUnauthorized();
      return null;
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        t("unifiIntegration.failedToLoadStatusCode", { status: res.status }),
      );
    }
    return parseUnifiStatus(json);
  }, [onUnauthorized]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchStatus();
      if (data) setStatus(data);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : t("unifiIntegration.failedToLoadStatus"),
      );
    } finally {
      setLoading(false);
    }
  }, [fetchStatus]);

  useEffect(() => {
    if (isOrgScoped) {
      setLoading(false);
      return;
    }
    void load();
  }, [isOrgScoped, load]);

  // GET /unifi/hosts is a LIVE call to UniFi — slow and able to fail (bad key → 502),
  // so it carries its own loading/error state and never blocks the rest of the panel.
  const loadHosts = useCallback(async () => {
    setHostsLoading(true);
    setHostsError(null);
    setHostsRejectedKeys([]);
    try {
      const res = await fetchWithAuth("/unifi/hosts");
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setHosts(null);
        setHostsSummary(null);
        // Never show the API's raw message on its own ("unauthorized" tells the
        // user nothing). An auth failure names the keys; anything else is generic.
        setHostsRejectedKeys(rejectedKeyLabels(json));
        // A 4xx is Breeze's own refusal ("Not connected", "Reconnect the
        // integration") and its message is the guidance; a 5xx relays UniFi.
        const message = (json as { message?: unknown }).message;
        setHostsError(
          res.status >= 400 && res.status < 500 && typeof message === "string" && message
            ? message
            : t("unifiIntegration.hostsLoadFailed"),
        );
        return;
      }
      const parsed = parseHostsResponse(json);
      setHosts(parsed.hosts);
      setHostsComplete(parsed.complete);
      setHostKeys(parsed.keys);
      setSiteSuggestions(new Map(Object.entries(parsed.suggestions ?? {})));
      setHostsSummary(parsed.summary ?? null);
    } catch {
      setHosts(null);
      setHostsSummary(null);
      setHostsError(t("unifiIntegration.couldNotReachUniFi"));
    } finally {
      setHostsLoading(false);
    }
  }, [onUnauthorized]);

  const loadDetails = useCallback(async () => {
    setDetailsError(null);
    setMappingsState((s) => (s === "error" ? "loading" : s));
    try {
      const [
        sitesRes,
        orgsRes,
        mappingsRes,
        runsRes,
        collectorsRes,
        agentLoad,
      ] = await Promise.all([
        fetchAllSitesAsResponse(),
        fetchAllOrganizationsAsResponse(),
        fetchWithAuth("/unifi/mappings"),
        fetchWithAuth("/unifi/sync-runs"),
        fetchWithAuth("/unifi/collectors"),
        loadAgentDevices(),
      ]);
      if (
        [sitesRes, orgsRes, mappingsRes, runsRes, collectorsRes].some(
          (r) => r.status === 401,
        ) ||
        agentLoad.kind === "unauthorized"
      ) {
        onUnauthorized();
        return;
      }
      // Track per-section failures so a non-401 error doesn't leave a picker
      // mysteriously empty with no explanation.
      const failed: string[] = [];
      const sitesJson = await sitesRes.json().catch(() => ({}));
      if (sitesRes.ok)
        setBreezeSites((sitesJson as { data?: BreezeSiteOption[] }).data ?? []);
      else failed.push("sites");
      const orgsJson = await orgsRes.json().catch(() => ({}));
      if (orgsRes.ok) setOrgs((orgsJson as { data?: OrgOption[] }).data ?? []);
      else failed.push("organizations");
      const mappingsJson = await mappingsRes.json().catch(() => null);
      const saved = (mappingsJson as { mappings?: SavedMapping[] } | null)?.mappings;
      if (mappingsRes.ok && Array.isArray(saved)) {
        setSavedMappings(saved);
        setMappingsState("ready");
        // Seed the picker selections from what's already persisted.
        setSelection(
          Object.fromEntries(
            saved.map((m) => [mapKey(m.unifiHostId, m.unifiSiteId), m.siteId]),
          ),
        );
      } else {
        setMappingsState("error");
        failed.push("mappings");
      }
      const runsJson = await runsRes.json().catch(() => ({}));
      if (runsRes.ok) setSyncRuns(parseSyncRuns(runsJson));
      else failed.push("sync history");
      const collectorsJson = await collectorsRes.json().catch(() => ({}));
      if (collectorsRes.ok) {
        const list =
          (collectorsJson as { collectors?: UnifiCollector[] }).collectors ??
          [];
        // These maps are keyed by UniFi host id (cloud collectors only). Self-hosted
        // collectors have a null host id and are managed by the Controllers card, so
        // exclude them here to keep the cloud collectors card behaving as before.
        const cloudList = list.filter(
          (col): col is UnifiCollector & { unifiHostId: string } =>
            col.unifiHostId != null,
        );
        setCollectors(
          Object.fromEntries(cloudList.map((col) => [col.unifiHostId, col])),
        );
        // Pre-fill each host's draft from its saved collector (key stays blank — never echoed back).
        setCollectorDrafts((prev) => {
          const next = { ...prev };
          for (const col of cloudList) {
            next[col.unifiHostId] = {
              siteId: col.siteId,
              collectorDeviceId: col.collectorDeviceId,
              controllerUrl: col.controllerUrl,
              apiKey: next[col.unifiHostId]?.apiKey ?? "",
            };
          }
          return next;
        });
      } else failed.push("collectors");
      if (agentLoad.kind === "ok") {
        setAgents(agentLoad.devices);
        setAgentsTruncated(agentLoad.truncated);
      } else {
        // Clear BOTH. Leaving a stale list under an error banner is bad enough;
        // leaving the truncation notice asserting "only the first N were
        // loaded" about a fetch that loaded nothing is a false factual claim.
        setAgents([]);
        setAgentsTruncated(false);
        failed.push(agentLoad.label);
      }
      if (failed.length > 0) {
        setDetailsError(
          t("unifiIntegration.someConfigurationFailed", {
            details: failed.join(", "),
          }),
        );
      }
      await loadHosts();
    } catch {
      // A rejected fetch (network drop, CORS) would otherwise be an unhandled
      // promise that silently leaves every picker empty.
      setMappingsState("error");
      setDetailsError(t("unifiIntegration.couldNotLoadConfiguration"));
    }
  }, [onUnauthorized, loadHosts]);

  // Self-hosted controller view: load the Breeze sites/orgs (for the pickers), agents
  // (for the collector select), registered controllers, saved mappings, and the
  // agent-discovered controller sites. No live api.ui.com /hosts call — sites come from
  // the on-network agent's poll (GET /unifi/controller-sites).
  const loadSelfHosted = useCallback(async () => {
    setDetailsError(null);
    setMappingsState((s) => (s === "error" ? "loading" : s));
    try {
      const [
        sitesRes,
        orgsRes,
        mappingsRes,
        collectorsRes,
        agentLoad,
        controllerSitesRes,
      ] = await Promise.all([
        fetchAllSitesAsResponse(),
        fetchAllOrganizationsAsResponse(),
        fetchWithAuth("/unifi/mappings"),
        fetchWithAuth("/unifi/collectors"),
        loadAgentDevices(),
        fetchWithAuth("/unifi/controller-sites"),
      ]);
      if (
        [
          sitesRes,
          orgsRes,
          mappingsRes,
          collectorsRes,
          controllerSitesRes,
        ].some((r) => r.status === 401) ||
        agentLoad.kind === "unauthorized"
      ) {
        onUnauthorized();
        return;
      }
      const failed: string[] = [];
      const sitesJson = await sitesRes.json().catch(() => ({}));
      if (sitesRes.ok)
        setBreezeSites((sitesJson as { data?: BreezeSiteOption[] }).data ?? []);
      else failed.push("sites");
      const orgsJson = await orgsRes.json().catch(() => ({}));
      if (orgsRes.ok) setOrgs((orgsJson as { data?: OrgOption[] }).data ?? []);
      else failed.push("organizations");
      const mappingsJson = await mappingsRes.json().catch(() => null);
      const saved = (mappingsJson as { mappings?: SavedMapping[] } | null)?.mappings;
      if (mappingsRes.ok && Array.isArray(saved)) {
        setSavedMappings(saved);
        setMappingsState("ready");
        setSelection(
          Object.fromEntries(
            saved.map((m) => [mapKey(m.unifiHostId, m.unifiSiteId), m.siteId]),
          ),
        );
      } else {
        setMappingsState("error");
        failed.push("mappings");
      }
      const collectorsJson = await collectorsRes.json().catch(() => ({}));
      if (collectorsRes.ok)
        setSelfHostedCollectors(
          (collectorsJson as { collectors?: UnifiCollector[] }).collectors ??
            [],
        );
      else failed.push("controllers");
      if (agentLoad.kind === "ok") {
        setAgents(agentLoad.devices);
        setAgentsTruncated(agentLoad.truncated);
      } else {
        // Clear BOTH. Leaving a stale list under an error banner is bad enough;
        // leaving the truncation notice asserting "only the first N were
        // loaded" about a fetch that loaded nothing is a false factual claim.
        setAgents([]);
        setAgentsTruncated(false);
        failed.push(agentLoad.label);
      }
      const controllerSitesJson = await controllerSitesRes
        .json()
        .catch(() => ({}));
      if (controllerSitesRes.ok)
        setControllerSites(
          (controllerSitesJson as { sites?: ControllerSite[] }).sites ?? [],
        );
      else failed.push("controller sites");
      if (failed.length > 0) {
        setDetailsError(
          t("unifiIntegration.someConfigurationFailed", {
            details: failed.join(", "),
          }),
        );
      }
    } catch {
      setMappingsState("error");
      setDetailsError(t("unifiIntegration.couldNotLoadConfiguration"));
    }
  }, [onUnauthorized]);

  // Load mapping/history detail once the connection status resolves to connected.
  // Only cloud connections have api.ui.com hosts/sites to map — the self-hosted
  // controller view (Task D2) is driven separately, so skip the cloud fetches.
  useEffect(() => {
    if (status?.connected === true && status?.connectionType !== "self_hosted")
      void loadDetails();
  }, [status?.connected, status?.connectionType, loadDetails]);

  useEffect(() => {
    if (status?.connected === true && status?.connectionType === "self_hosted")
      void loadSelfHosted();
  }, [status?.connected, status?.connectionType, loadSelfHosted]);

  const handleSaveMappings = useCallback(async () => {
    if (!hosts || mappingsState !== "ready") return;
    const mappings = hosts.flatMap((h) =>
      h.sites.flatMap((s) => {
        const siteId = selection[mapKey(h.id, s.id)];
        if (!siteId) return [];
        return [
          {
            unifiHostId: h.id,
            unifiSiteId: s.id,
            unifiHostName: h.name,
            unifiSiteName: s.name,
            siteId,
          },
        ];
      }),
    );
    // Deletions are explicit (#11808): only mappings the user cleared on a row
    // that is in the live list. Never `hostIds` - a key that failed to read
    // makes hosts disappear, and absence must not delete a mapping.
    const removeMappingIds = computeRemoveMappingIds(
      savedMappings,
      hosts,
      selection,
      mappings,
    );
    setSavingMappings(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/unifi/mappings", {
            method: "PUT",
            body: JSON.stringify({ mappings, removeMappingIds }),
          }),
        errorFallback: t("unifiIntegration.failedToSaveSiteMappings"),
        successMessage: t("unifiIntegration.siteMappingsSaved"),
        // A stale tab (loaded before this release) cannot name its deletions.
        friendly: (code) =>
          code === "UNIFI_EXPLICIT_DELETES_REQUIRED"
            ? t("unifiIntegration.saveNeedsReload")
            : undefined,
        onUnauthorized,
      });
      await loadDetails();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (
        err instanceof ActionError &&
        err.code === "UNIFI_EXPLICIT_DELETES_REQUIRED"
      ) {
        setLoadError(t("unifiIntegration.saveNeedsReload"));
        return;
      }
      if (!(err instanceof ActionError))
        handleActionError(err, t("unifiIntegration.failedToSaveSiteMappings"));
    } finally {
      setSavingMappings(false);
    }
  }, [hosts, selection, savedMappings, mappingsState, onUnauthorized, loadDetails]);

  // After a key mutation: refresh the key list (from GET /unifi) and the live
  // hosts/mappings WITHOUT the full-panel loading state `load()` shows.
  const handleKeysChanged = useCallback(async () => {
    try {
      const data = await fetchStatus();
      if (data) setStatus(data);
      await loadDetails();
    } catch {
      setDetailsError(t("unifiIntegration.couldNotLoadConfiguration"));
    }
  }, [fetchStatus, loadDetails]);

  // Register/update a self-hosted controller, then reload collectors + controller sites.
  const handleRegisterController = useCallback(async () => {
    const { controllerUrl, collectorDeviceId, siteId, apiKey } =
      controllerDraft;
    if (
      !siteId ||
      !collectorDeviceId ||
      !controllerUrl.trim() ||
      !apiKey.trim()
    ) {
      setLoadError(
        t("unifiIntegration.pickTheSiteThisControllerServesACollector"),
      );
      return;
    }
    setRegisteringController(true);
    setLoadError(null);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/unifi/controllers", {
            method: "PUT",
            body: JSON.stringify({
              siteId,
              collectorDeviceId,
              controllerUrl: controllerUrl.trim(),
              apiKey: apiKey.trim(),
            }),
          }),
        errorFallback: t("unifiIntegration.failedToRegisterTheController"),
        successMessage: t("unifiIntegration.controllerRegistered"),
        onUnauthorized,
      });
      // The next controller starts from the same default location: the card's
      // preselect only re-runs when that default changes.
      setControllerDraft({
        ...emptyControllerDraft,
        siteId: defaultControllerSiteId(sitesByOrg) ?? "",
      });
      await loadSelfHosted();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(
          err,
          t("unifiIntegration.failedToRegisterTheController"),
        );
    } finally {
      setRegisteringController(false);
    }
  }, [controllerDraft, sitesByOrg, onUnauthorized, loadSelfHosted]);

  // Map each agent-discovered controller site to a Breeze site via the shared
  // PUT /unifi/mappings, using the collector id as the sentinel unifiHostId.
  const handleSaveControllerMappings = useCallback(async () => {
    if (!controllerSites || mappingsState !== "ready") return;
    const mappings = controllerSites.flatMap((s) => {
      const siteId = selection[mapKey(s.collectorId, s.localSiteId)];
      if (!siteId) return [];
      return [
        {
          unifiHostId: s.collectorId,
          unifiSiteId: s.localSiteId,
          unifiSiteName: s.name ?? undefined,
          siteId,
        },
      ];
    });
    // As for cloud: only the mappings cleared on a row that is shown, by id. A
    // site the agent no longer reports must not lose its mapping by absence.
    const removeMappingIds = computeRemoveMappingIds(
      savedMappings,
      controllerSites.map((s) => ({
        id: s.collectorId,
        name: s.collectorId,
        sites: [{ id: s.localSiteId, name: s.name ?? s.localSiteId }],
      })),
      selection,
      mappings,
    );
    setSavingControllerMappings(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/unifi/mappings", {
            method: "PUT",
            body: JSON.stringify({ mappings, removeMappingIds }),
          }),
        errorFallback: t("unifiIntegration.failedToSaveSiteMappings"),
        successMessage: t("unifiIntegration.siteMappingsSaved"),
        onUnauthorized,
      });
      await loadSelfHosted();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(err, t("unifiIntegration.failedToSaveSiteMappings"));
    } finally {
      setSavingControllerMappings(false);
    }
  }, [controllerSites, selection, savedMappings, mappingsState, onUnauthorized, loadSelfHosted]);

  const updateDraft = useCallback(
    (hostId: string, patch: Partial<CollectorDraft>) => {
      setCollectorDrafts((prev) => {
        const base = prev[hostId] ?? {
          siteId: "",
          collectorDeviceId: "",
          controllerUrl: "",
          apiKey: "",
        };
        return { ...prev, [hostId]: { ...base, ...patch } };
      });
    },
    [],
  );

  const handleSaveCollector = useCallback(
    async (hostId: string) => {
      const draft = collectorDrafts[hostId];
      if (
        !draft?.siteId ||
        !draft.collectorDeviceId ||
        !draft.controllerUrl.trim() ||
        !draft.apiKey.trim()
      ) {
        setLoadError(t("unifiIntegration.pickABreezeSiteACollectorAgentAnd"));
        return;
      }
      setSavingCollector(hostId);
      setLoadError(null);
      try {
        await runAction({
          request: () =>
            fetchWithAuth("/unifi/collectors", {
              method: "PUT",
              body: JSON.stringify({
                unifiHostId: hostId,
                siteId: draft.siteId,
                collectorDeviceId: draft.collectorDeviceId,
                controllerUrl: draft.controllerUrl.trim(),
                apiKey: draft.apiKey.trim(),
              }),
            }),
          errorFallback: t("unifiIntegration.failedToSaveTheUniFiCollector"),
          successMessage: t("unifiIntegration.unifiCollectorSaved"),
          onUnauthorized,
        });
        // Clear the entered key from memory; reload status.
        updateDraft(hostId, { apiKey: "" });
        await loadDetails();
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return;
        if (!(err instanceof ActionError))
          handleActionError(
            err,
            t("unifiIntegration.failedToSaveTheUniFiCollector"),
          );
      } finally {
        setSavingCollector(null);
      }
    },
    [collectorDrafts, onUnauthorized, loadDetails, updateDraft],
  );

  const handleLoadTelemetry = useCallback(
    async (siteId: string) => {
      telemetrySiteRef.current = siteId;
      setTelemetrySite(siteId);
      setTelemetry(null);
      setTelemetryError(null);
      if (!siteId) return;
      const reqId = ++telemetryReqId.current;
      setTelemetryLoading(true);
      try {
        const res = await fetchWithAuth(
          `/unifi/telemetry?siteId=${encodeURIComponent(siteId)}`,
        );
        if (reqId !== telemetryReqId.current) return; // superseded by a newer site selection
        if (res.status === 401) return onUnauthorized();
        const json = await res.json().catch(() => ({}));
        if (res.ok) {
          setTelemetry({
            devices: (json as { devices?: TelemetryDevice[] }).devices ?? [],
            clients: (json as { clients?: TelemetryClient[] }).clients ?? [],
          });
        } else {
          // Surface 403/404/500 instead of rendering an empty panel that reads as
          // "no data" — the backend computes a precise message we'd otherwise drop.
          setTelemetryError(
            (json as { error?: string }).error ??
              t("unifiIntegration.failedToLoadTelemetryCode", {
                status: res.status,
              }),
          );
        }
      } catch {
        if (reqId === telemetryReqId.current)
          setTelemetryError(t("unifiIntegration.couldNotReachTelemetry"));
      } finally {
        if (reqId === telemetryReqId.current) setTelemetryLoading(false);
      }
    },
    [onUnauthorized],
  );

  const handleRemoveCollector = useCallback(
    async (hostId: string, hostName: string) => {
      setRemovingCollector(hostId);
      try {
        await runAction({
          request: () =>
            fetchWithAuth(`/unifi/collectors/${encodeURIComponent(hostId)}`, { method: "DELETE" }),
          errorFallback: t("unifiIntegration.failedToRemoveCollector"),
          successMessage: t("unifiIntegration.collectorRemoved", { name: hostName }),
          onUnauthorized,
        });
        // Drop this console only. Reading everything again would overwrite what
        // was typed for the other consoles.
        const without = <T,>(all: Record<string, T>) =>
          Object.fromEntries(Object.entries(all).filter(([id]) => id !== hostId));
        setCollectors(without);
        setCollectorDrafts(without);
        if (telemetrySiteRef.current) void handleLoadTelemetry(telemetrySiteRef.current);
      } catch (err) {
        handleActionError(err, t("unifiIntegration.failedToRemoveCollector"));
      } finally {
        setRemovingCollector(null);
      }
    },
    [onUnauthorized, handleLoadTelemetry, t],
  );

  const handleConnect = useCallback(async () => {
    const key = apiKey.trim();
    if (!key) {
      setLoadError(t("unifiIntegration.enterAUniFiSiteManagerAPIKeyTo"));
      return;
    }
    setConnecting(true);
    setLoadError(null);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/unifi/connect", {
            method: "POST",
            body: JSON.stringify({ apiKey: key }),
          }),
        errorFallback: t("unifiIntegration.failedToConnectToUniFi"),
        successMessage: t("unifiIntegration.unifiConnected"),
        onUnauthorized,
      });
      setApiKey("");
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(err, t("unifiIntegration.failedToConnectToUniFi"));
    } finally {
      setConnecting(false);
    }
  }, [apiKey, load, onUnauthorized]);

  const handleConnectSelfHosted = useCallback(async () => {
    const label = accountLabel.trim();
    setConnecting(true);
    setLoadError(null);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/unifi/connect-self-hosted", {
            method: "POST",
            body: JSON.stringify({ accountLabel: label || undefined }),
          }),
        errorFallback: t(
          "unifiIntegration.failedToConnectTheSelfHostedUniFiController",
        ),
        successMessage: t(
          "unifiIntegration.selfHostedUniFiControllerConnected",
        ),
        onUnauthorized,
      });
      setAccountLabel("");
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(
          err,
          t("unifiIntegration.failedToConnectTheSelfHostedUniFiController"),
        );
    } finally {
      setConnecting(false);
    }
  }, [accountLabel, load, onUnauthorized]);

  const handleSync = useCallback(async () => {
    if (syncAbortRef.current) return;
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setSyncing(true);
    const readRuns = async (): Promise<SyncRun[]> => {
      const res = await fetchWithAuth("/unifi/sync-runs");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseSyncRuns(await res.json());
    };
    const syncedAt = (row: UnifiStatus) => row.lastSyncAt ?? null;
    try {
      // What was there before the request. A read that fails here is made up for
      // by the first good one after it, never by what the page loaded earlier.
      const [startStatus, startRuns] = await Promise.all([
        fetchStatus().catch(() => null),
        readRuns().catch(() => null),
      ]);
      let beforeAt = startStatus?.connected ? syncedAt(startStatus) : undefined;
      let known = startRuns && new Set(startRuns.map((run) => run.id));
      await runAction({
        request: () => fetchWithAuth("/unifi/sync", { method: "POST" }),
        errorFallback: t("unifiIntegration.failedToSyncUniFiSites"),
        successMessage: t("unifiIntegration.unifiSyncStarted"),
        onUnauthorized,
      });
      type SyncEnd = { status?: string | null; error?: string | null };
      const seen: { status: UnifiStatus | null; runs: SyncRun[] | null; run: SyncRun | null; end: SyncEnd | null } =
        { status: null, runs: null, run: null, end: null };
      await pollUntil({
        signal: controller.signal,
        check: async () => {
          // The status first: a run saves its row before it moves the status.
          const now = await fetchStatus();
          if (!now || controller.signal.aborted) return false;
          if (!now.connected) {
            // Disconnected somewhere else: show that, there is no sync to report.
            setStatus(now);
            controller.abort();
            return false;
          }
          const lastAt = seen.status ? syncedAt(seen.status) : beforeAt;
          seen.status = now;
          const runs = await readRuns();
          seen.runs = runs;
          if (known === null || beforeAt === undefined) {
            known ??= new Set(runs.map((run) => run.id));
            beforeAt ??= syncedAt(now);
            return false;
          }
          const before = known;
          const added = runs.filter((run) => !before.has(run.id));
          const mine = added.find((run) => run.trigger === "manual" && run.status !== "running");
          if (mine) {
            seen.end = mine;
            // The status follows the row a moment later; one more read shows both.
            if (seen.run || syncedAt(now) !== lastAt) return true;
            seen.run = mine;
            return false;
          }
          // A run that could not be saved leaves no row, only a failed status.
          if (added.length === 0 && now.lastSyncStatus === "failed" && syncedAt(now) !== beforeAt) {
            seen.end = { status: now.lastSyncStatus, error: now.lastSyncError };
            return true;
          }
          return false;
        },
      });
      if (controller.signal.aborted) return;
      // Status and history only: the other cards hold what the user is typing.
      if (seen.status) setStatus(seen.status);
      if (seen.runs) setSyncRuns(seen.runs);
      const { end } = seen;
      const reason = end?.error ?? "";
      if (!end) {
        showToast({ type: "warning", message: t("unifiIntegration.syncStillRunning") });
      } else if (end.status === "failed") {
        showToast({
          type: "error",
          message: reason
            ? t("unifiIntegration.syncFailedReason", { reason })
            : t("unifiIntegration.syncFailed"),
        });
      } else if (end.status === "partial") {
        showToast({
          type: "warning",
          message: reason
            ? t("unifiIntegration.syncPartialReason", { reason })
            : t("unifiIntegration.syncPartial"),
        });
      } else {
        showToast({ type: "success", message: t("unifiIntegration.syncFinished") });
      }
    } catch (err) {
      handleActionError(err, t("unifiIntegration.failedToSyncUniFiSites"));
    } finally {
      if (syncAbortRef.current === controller) syncAbortRef.current = null;
      setSyncing(false);
    }
  }, [fetchStatus, onUnauthorized, t]);

  const handleDisconnect = useCallback(async () => {
    setDisconnecting(true);
    try {
      await runAction({
        request: () => fetchWithAuth("/unifi/disconnect", { method: "POST" }),
        errorFallback: t("unifiIntegration.failedToDisconnectUniFi"),
        successMessage: t("unifiIntegration.unifiDisconnected"),
        onUnauthorized,
      });
      syncAbortRef.current?.abort(); // nothing left to wait for
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError))
        handleActionError(err, t("unifiIntegration.failedToDisconnectUniFi"));
    } finally {
      setDisconnecting(false);
    }
  }, [load, onUnauthorized]);

  // Connected vs. not is the API's `connected` boolean. The `status` string then
  // distinguishes healthy ('connected') from degraded ('error' / 'reauth_required').
  const isConnected = status?.connected === true;
  // Cloud connections expose api.ui.com-backed affordances (Sync now, host/site mapping,
  // collectors, sync history). Self-hosted controllers (Task D2) don't, so those are hidden.
  const isSelfHosted = isConnected && status?.connectionType === "self_hosted";
  const isCloud = isConnected && !isSelfHosted;
  const needsReauth = isConnected && status?.status === "reauth_required";
  const hasError = isConnected && status?.status === "error";

  // One-click accept for a site suggestion (same vein as the Pax8 company
  // chip): map the suggested site onto the first Breeze site of the suggested
  // org through the existing PUT /unifi/mappings upsert path, then reload the
  // mappings and the hosts (so the suggestion list recomputes without it).
  // Shared with the review modal's bulk confirm: one PUT for many sites, one
  // reload. A key whose org has no site is skipped, never half-written.
  const upsertSiteMappings = useCallback(async (entries: ReadonlyArray<{ key: string; orgId: string }>) => {
    const mappings = entries.flatMap(({ key, orgId }) => {
      const sep = key.indexOf("::");
      if (sep < 0) return [];
      const hostId = key.slice(0, sep);
      const siteId = key.slice(sep + 2);
      const group = sitesByOrg.find((g) => g.id === orgId);
      const site = group?.sites[0];
      if (!site) return [];
      const host = hosts?.find((h) => h.id === hostId);
      const unifiSite = host?.sites.find((s) => s.id === siteId);
      return [{
        unifiHostId: hostId,
        unifiSiteId: siteId,
        unifiHostName: host?.name,
        unifiSiteName: unifiSite?.name,
        siteId: site.id,
      }];
    });
    if (mappings.length === 0) return;
    setSavingMappings(true);
    try {
      const res = await fetchWithAuth("/unifi/mappings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mappings }),
      });
      if (res.ok) {
        await loadDetails();
        await loadHosts();
      }
    } finally {
      setSavingMappings(false);
    }
  }, [sitesByOrg, hosts, loadDetails, loadHosts]);

  const acceptSiteSuggestion = useCallback(async (key: string, orgId: string) => {
    await upsertSiteMappings([{ key, orgId }]);
  }, [upsertSiteMappings]);

  // Bulk confirm from the review modal: every checked site's suggested org,
  // resolved from the live suggestion map. Rows that stopped being plain
  // matches (someone mapped them meanwhile) are skipped, never forced.
  const acceptSiteSuggestions = useCallback(async (keys: readonly string[]) => {
    const entries = keys.flatMap((key) => {
      const s = siteSuggestions.get(key);
      return s && s.status === "match" ? [{ key, orgId: s.orgId }] : [];
    });
    await upsertSiteMappings(entries);
  }, [siteSuggestions, upsertSiteMappings]);

  return {
    isOrgScoped,
    status,
    apiKey,
    setApiKey,
    connectMode,
    setConnectMode,
    accountLabel,
    setAccountLabel,
    loading,
    loadError,
    connecting,
    syncing,
    disconnecting,
    hosts,
    hostsLoading,
    hostsError,
    hostsRejectedKeys,
    hostsComplete,
    hostKeys,
    siteSuggestions,
    hostsSummary,
    acceptSiteSuggestion,
    acceptSiteSuggestions,
    savedMappings,
    mappingsState,
    loadDetails,
    handleKeysChanged,
    selection,
    setSelection,
    savingMappings,
    syncRuns,
    collectors,
    agents,
    agentsTruncated,
    translateDeviceStatus,
    collectorDrafts,
    savingCollector,
    removingCollector,
    selfHostedCollectors,
    controllerSites,
    controllerDraft,
    setControllerDraft,
    registeringController,
    savingControllerMappings,
    telemetrySite,
    telemetry,
    telemetryLoading,
    telemetryError,
    detailsError,
    sitesByOrg,
    isConnected,
    isSelfHosted,
    isCloud,
    needsReauth,
    hasError,
    loadHosts,
    loadSelfHosted,
    updateDraft,
    handleSaveMappings,
    handleRegisterController,
    handleSaveControllerMappings,
    handleSaveCollector,
    handleRemoveCollector,
    handleLoadTelemetry,
    handleConnect,
    handleConnectSelfHosted,
    handleSync,
    handleDisconnect,
  };
}
