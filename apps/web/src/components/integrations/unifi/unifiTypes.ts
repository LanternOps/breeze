// Shared types + small pure helpers for the UniFi integration panel, split out
// of UnifiIntegration.tsx (#2382) so `useUnifiIntegration` and the per-card
// components can share a single definition instead of redeclaring shapes.

export type ConnectionStatus = "connected" | "error" | "reauth_required";

// Mirrors the GET /unifi contract: `{ connected: false }` when not connected, otherwise
// `{ connected: true, connectionType, status, accountLabel, lastSyncAt, lastSyncStatus, lastSyncError }`.
export type UnifiConnectionType = "cloud" | "self_hosted";
export interface UnifiStatus {
  connected: boolean;
  connectionType?: UnifiConnectionType;
  status?: ConnectionStatus;
  accountLabel?: string | null;
  lastSyncAt?: string | null;
  lastSyncStatus?: string | null;
  lastSyncError?: string | null;
  // One entry per Site Manager API key (cloud connections only; empty/absent
  // for self-hosted). #11808.
  keys?: UnifiKeySummary[];
}

// Per-key status. Unlike the connection-level ConnectionStatus this has
// `pending` (a key that has not completed its first read).
export type UnifiKeyStatus = "pending" | "connected" | "reauth_required" | "error";
export interface UnifiKeySummary {
  id: string;
  label: string;
  keyLast4: string | null;
  isEnabled: boolean;
  status: UnifiKeyStatus;
  lastSyncAt: string | null;
  lastSyncStatus: "success" | "failed" | "skipped" | null;
  lastSyncError: string | null;
  lastOkAt: string | null;
  hostsSeen: number | null;
  sitesSeen: number | null;
  createdAt: string;
}

// Live host+site list discovered from GET /unifi/hosts (calls UniFi directly).
export interface UnifiHostOption {
  id: string;
  name: string;
  model?: string | null;
  // Ids of the API keys that can see this host / site (#11808).
  keyIds?: string[];
  sites: Array<{ id: string; name: string; keyIds?: string[] }>;
}
// Per-key outcome of one GET /unifi/hosts read.
export interface HostKeyOutcome {
  id: string;
  label: string;
  ok: boolean;
  error?: string;
}
// Parsed GET /unifi/hosts. `complete: false` = at least one key failed, so the
// list may be missing sites. `suggestions`/`summary` are the name-match
// suggestions for the unmapped live sites (same vein as the Pax8 company and
// backup-customer suggestions); an older API omits them.
export interface HostsResponse {
  hosts: UnifiHostOption[];
  keys: HostKeyOutcome[];
  complete: boolean;
  suggestions?: Record<string, UnifiSiteSuggestion>;
  summary?: { unmapped: number; suggested: number };
}
// One name-match suggestion for an unmapped site, keyed by `mapKey(host, site)`.
// Mirrors the API's OrgSuggestion union; `contested` should never appear for
// sites (many_to_one cardinality) but is typed for completeness.
// `matchedOn` records which field produced the match: the host name (primary)
// or the site name (fallback), so the review list can show the meaningful name.
export type UnifiSiteSuggestion =
  | { status: 'match'; orgId: string; orgName: string; tier: 'exact' | 'normalized' | 'code'; matchKey: string; matchedOn?: 'host' | 'site' }
  | { status: 'ambiguous'; candidates: Array<{ orgId: string; orgName: string }>; tier: 'exact' | 'normalized' | 'code'; matchKey: string; matchedOn?: 'host' | 'site' }
  | {
      status: 'contested';
      orgId: string;
      orgName: string;
      tier: 'exact' | 'normalized' | 'code';
      matchKey: string;
      matchedOn?: 'host' | 'site';
      contestedWith: Array<{ unifiHostId: string; unifiSiteId: string; unifiSiteName: string; unifiHostName: string }>;
    };
// Breeze sites/orgs that a UniFi site can be mapped onto (from GET /orgs/*).
export interface BreezeSiteOption {
  id: string;
  name: string;
  orgId: string;
}
export interface OrgOption {
  id: string;
  name: string;
  type?: string;
}
// Currently-saved mappings (from GET /unifi/mappings).
export interface SavedMapping {
  id: string;
  orgId: string;
  siteId: string;
  unifiHostId: string;
  unifiSiteId: string;
  unifiHostName: string | null;
  unifiSiteName: string | null;
}
// Sync-run ledger rows (from GET /unifi/sync-runs).
export interface SyncRun {
  id: string;
  trigger: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  hostsSeen: number;
  devicesCreated: number;
  devicesUpdated: number;
  devicesUnchanged: number;
  devicesRemoved: number;
  error: string | null;
  // Cloud sites listed with no mapping when the run read them; null = not
  // recorded (older runs, failed runs, runs with zero mappings or an
  // incomplete site list).
  sitesUnmapped?: number | null;
  // Per-key outcomes of this run; null = not recorded (older runs).
  keyResults?: SyncRunKeyResult[] | null;
}
export interface SyncRunKeyResult {
  keyId: string;
  label: string;
  status: "success" | "failed" | "skipped";
  authFailure: boolean;
  hostsSeen: number | null;
  sitesSeen: number | null;
  hostIds: string[] | null;
  error: string | null;
}

// Per-console deep-telemetry collector config (from GET /unifi/collectors).
// `unifiHostId` is null for self-hosted controllers (no cloud host) — they're
// keyed on their own row id instead.
export interface UnifiCollector {
  id: string;
  unifiHostId: string | null;
  siteId: string;
  collectorDeviceId: string;
  controllerUrl: string;
  isEnabled: boolean;
  status: string;
  firmwareOk: boolean | null;
  lastPollAt: string | null;
  lastPollStatus: string | null;
  lastPollError: string | null;
}
// Agent devices eligible to be a collector (from GET /devices).
// Field names mirror the devices list response (apps/api/src/routes/devices/core.ts):
// it returns `hostname` + `displayName`, never a `name`.
export interface AgentDevice {
  id: string;
  hostname: string | null;
  displayName: string | null;
  siteId: string | null;
  status?: string | null;
}

export interface RadioOverview {
  frequencyGHz: number;
  channel: number | null;
  channelWidthMHz: number | null;
  wlanStandard: string | null;
}
export interface RadioStatistics {
  frequencyGHz: number;
  txRetriesPct: number | null;
}

// Deep telemetry rows (from GET /unifi/telemetry?siteId=).
export interface TelemetryDevice {
  id: string;
  unifiDeviceId: string;
  name: string | null;
  mac: string | null;
  uptimeSeconds: number | null;
  numClients: number | null;
  isStale: boolean;
  // Wi-Fi additions (all optional: the API may omit them).
  online?: boolean | null;
  controllerState?: string | null;
  wifiCapable?: boolean | null;
  cpuPct?: number | null;
  memPct?: number | null;
  wirelessClientCount?: number | null;
  uplinkRxRateBps?: number | null;
  uplinkTxRateBps?: number | null;
  radioOverview?: RadioOverview[] | null;
  radioStatistics?: RadioStatistics[] | null;
  deviceInventoryObservedAt?: string | null;
  wifiDetailObservedAt?: string | null;
  wifiStatisticsObservedAt?: string | null;
  wifiClientsObservedAt?: string | null;
  statisticsLastHeartbeatAt?: string | null;
  statisticsNextHeartbeatAt?: string | null;
  // When poePorts was last read; kept between visits of the rotating detail window.
  poeObservedAt?: string | null;
  // PoE-capable ports from the controller's device detail (#7271). Fields the
  // controller did not report are absent; it reports no delivered power.
  poePorts: Array<{
    port_idx?: number;
    up?: boolean;
    link_speed_mbps?: number;
    poe_standard?: string;
    poe_type?: number;
    poe_enabled?: boolean;
    poe_state?: string;
  }> | null;
}
export interface TelemetryClient {
  id: string;
  mac: string;
  hostname: string | null;
  ipAddress: string | null;
  connectedDeviceId: string | null;
  isWired: boolean | null;
  ssid: string | null;
  signalDbm: number | null;
  isStale: boolean;
}
// Per-host draft for the collector config form.
export interface CollectorDraft {
  siteId: string;
  collectorDeviceId: string;
  controllerUrl: string;
  apiKey: string;
}
// Agent-discovered local site on a self-hosted controller (from GET /unifi/controller-sites).
// `collectorId` is the unifi_collectors row id, used as the sentinel host id when mapping.
export interface ControllerSite {
  collectorId: string;
  localSiteId: string;
  name: string | null;
  mapped: boolean;
}
// Registration draft for a self-hosted controller (Task D2).
export interface ControllerDraft {
  controllerUrl: string;
  collectorDeviceId: string;
  siteId: string;
  apiKey: string;
}

// Breeze sites grouped by organization, for the <optgroup> pickers.
export interface SiteGroup {
  id: string;
  name: string;
  isInternal: boolean;
  sites: BreezeSiteOption[];
}

// Stable key for a discovered UniFi site within a host (host ids repeat across hosts otherwise).
export const mapKey = (hostId: string, unifiSiteId: string) =>
  `${hostId}::${unifiSiteId}`;
