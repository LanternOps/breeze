import {
  VULN_SKIP_REASONS,
  type BulkActionResult,
  type CveCatalogRecord,
  type DeviceVulnFinding,
  type DeviceVulnSoftwareResponse,
  type DeviceVulnStats,
  type FleetVulnStats,
  type GroupFinding,
  type RemediatePreview,
  type RemediateResult,
  type SkippedItem,
  type SoftwareGroup,
  type SoftwareGroupDetail,
  type SoftwareGroupDeviceFindings,
  type VulnSeverity,
  type VulnStatus,
  type VulnTicketPriority,
  type VulnTicketResult,
} from '@breeze/shared';

import { fetchWithAuth } from '../../stores/auth';
import { i18n } from '../i18n';
import { navigateTo } from '@/lib/navigation';
import { fetchForOrg } from '../orgFetch';
import { runAction, ActionError } from '../runAction';
import { failedRead, listIn } from './failedRead';
import { showToast } from '../../components/shared/Toast';

// Re-export the shared fleet-triage domain types so existing web call sites that
// import them from this module keep working (single source of truth is
// @breeze/shared; this module is just the web-side barrel for them).
export type {
  BulkActionResult,
  CveCatalogRecord,
  DeviceVulnFinding,
  DeviceVulnSoftwareResponse,
  DeviceVulnStats,
  FleetVulnStats,
  GroupCve,
  GroupDevice,
  GroupFinding,
  GroupVersion,
  RemediateResult,
  SoftwareGroup,
  SoftwareGroupDetail,
  SoftwareGroupDeviceFindings,
  VulnTicketResult,
} from '@breeze/shared';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** A per-(device, CVE) finding row as returned by GET /api/v1/vulnerabilities/devices/:id. */
export interface DeviceVulnerabilityItem {
  id: string; // device_vulnerabilities id
  deviceId: string;
  vulnerabilityId: string;
  cveId: string;
  cvssScore: number | null;
  cvssVector: string | null;
  severity: VulnSeverity | null;
  knownExploited: boolean;
  epssScore: number | null;
  riskScore: number | null;
  status: VulnStatus;
  detectedAt: string;
  patchAvailable: boolean;
}

/** A CVE aggregated across the fleet (one row per CVE, with affected-device count). Server-side aggregated. */
export interface FleetVulnerability {
  id: string; // vulnerabilityId (stable aggregate key)
  cveId: string;
  cvssScore: number | null;
  severity: VulnSeverity | null;
  knownExploited: boolean;
  epssScore: number | null;
  riskScore: number | null;
  deviceCount: number;
  /** Vendor fix published (global catalog flag) — NOT "Ready". */
  patchAvailable: boolean;
  /**
   * Devices where an open finding for this CVE is "Ready": a managed patch is
   * pending AND approved for the partner (#9533 — same definition as the
   * By-software column and the "Patch ready" tile).
   */
  patchReadyDeviceCount: number;
  statuses: VulnStatus[];
}

export interface VulnerabilityFilters {
  status?: string;
  severity?: string;
  cve?: string;
  kevOnly?: boolean;
  patchAvailable?: boolean;
  /** Only findings whose accepted-risk window expires within N days. */
  expiringWithinDays?: number;
}

/** Fleet dashboard: CVEs across all accessible devices, aggregated + risk-sorted by the server. */
export async function fetchVulnerabilities(
  filters: VulnerabilityFilters = {},
): Promise<{ items: FleetVulnerability[]; hasMore: boolean }> {
  const res = await fetchWithAuth(
    `/vulnerabilities${buildVulnQuery({
      status: filters.status,
      severity: filters.severity,
      cve: filters.cve,
      kevOnly: filters.kevOnly,
      patchAvailable: filters.patchAvailable,
      expiringWithinDays: filters.expiringWithinDays,
    })}`,
  );
  if (!res.ok) throw await failedRead(res, 'vulnerabilities');
  const body = (await res.json()) as { items?: FleetVulnerability[]; hasMore?: boolean };
  return { items: listIn(body.items, 'vulnerabilities'), hasMore: body.hasMore ?? false };
}

/** Per-device findings (one row per CVE on the device) for the device tab. */
export async function fetchDeviceVulnerabilities(
  deviceId: string,
  filters: VulnerabilityFilters = {},
): Promise<{ items: DeviceVulnerabilityItem[] }> {
  const res = await fetchWithAuth(
    `/vulnerabilities/devices/${deviceId}${buildVulnQuery({
      status: filters.status,
      severity: filters.severity,
      cve: filters.cve,
      kevOnly: filters.kevOnly,
      patchAvailable: filters.patchAvailable,
    })}`,
  );
  if (!res.ok) throw await failedRead(res, 'device vulnerabilities');
  const body = (await res.json()) as { items?: DeviceVulnerabilityItem[] };
  return { items: listIn(body.items, 'device vulnerabilities') };
}

/** Device tab: software-grouped findings + posture stats for one device. */
export async function fetchDeviceSoftwareGroups(
  deviceId: string,
  filters: { status?: string } = {},
  orgId?: string,
): Promise<DeviceVulnSoftwareResponse> {
  const res = await fetchForOrg(
    orgId,
    `/vulnerabilities/devices/${deviceId}/software${buildVulnQuery({ status: filters.status })}`,
  );
  if (!res.ok) throw await failedRead(res, 'device vulnerabilities');
  const body = (await res.json()) as Partial<DeviceVulnSoftwareResponse>;
  return {
    groups: listIn(body.groups, 'device software groups'),
    findings: listIn(body.findings, 'device findings'),
    stats: body.stats ?? {
      openTotal: 0, critical: 0, high: 0, medium: 0, low: 0, unscored: 0,
      kevFindingCount: 0, patchReadyFindingCount: 0,
    },
  };
}

// ---- Fleet triage: software groups, stats, CVE detail ----

export interface VulnFleetFilters {
  search: string;
  severity: string; // '' = all
  status: string; // 'open' default
  kevOnly: boolean;
  patchAvailable: boolean;
  /** Only findings whose accepted-risk window expires within N days (set by the
   *  "Accepted, expiring soon" stat card; no visible filter-bar control). */
  expiringWithinDays?: number;
}

/** GET /vulnerabilities/:cveId/devices — the catalog record plus its findings. Web-only wire wrapper. */
export interface CveDevicesPayload {
  cve: CveCatalogRecord;
  findings: GroupFinding[];
}

// ---- Pure helpers (exported for tests) ----

export function buildVulnQuery(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '' || value === false) continue;
    q.set(key, String(value));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

/**
 * Summarize a `skipped[]` list as distinct reasons with counts, each code in
 * the reader's words. A code this page does not know reads as "unknown", so a
 * new server code never renders raw. e.g. "10 finding not found, 8 site access denied".
 */
export function summarizeSkipReasons(skipped: SkippedItem[]): string {
  const counts = new Map<string, number>();
  for (const { reason } of skipped) {
    const code = (VULN_SKIP_REASONS as readonly string[]).includes(reason) ? reason : 'unknown';
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([code, count]) => `${count} ${i18n.t(/* i18n-dynamic */ `vulnerabilities:outcome.skipReasons.${code}`)}`)
    .join(', ');
}

function withSkipped(text: string, skipped: SkippedItem[]): string {
  if (skipped.length === 0) return text;
  return i18n.t('vulnerabilities:outcome.withSkipped', { text, count: skipped.length, reasons: summarizeSkipReasons(skipped) });
}

export function bulkSummary(kind: 'accepted' | 'mitigated', succeeded: number, skipped: SkippedItem[]): string {
  return withSkipped(
    kind === 'accepted'
      ? i18n.t('vulnerabilities:outcome.accepted', { count: succeeded })
      : i18n.t('vulnerabilities:outcome.mitigated', { count: succeeded }),
    skipped,
  );
}

// ---- Reads: fleet triage ----

export async function fetchSoftwareGroups(
  filters: VulnFleetFilters,
): Promise<{ items: SoftwareGroup[]; hasMore: boolean }> {
  const res = await fetchWithAuth(
    `/vulnerabilities/software${buildVulnQuery({
      status: filters.status,
      severity: filters.severity,
      search: filters.search,
      kevOnly: filters.kevOnly,
      patchAvailable: filters.patchAvailable,
      expiringWithinDays: filters.expiringWithinDays,
    })}`,
  );
  if (!res.ok) throw await failedRead(res, 'software groups');
  const body = (await res.json()) as { items?: SoftwareGroup[]; hasMore?: boolean };
  return { items: listIn(body.items, 'software groups'), hasMore: body.hasMore ?? false };
}

export async function fetchSoftwareGroupDetail(groupKey: string): Promise<SoftwareGroupDetail> {
  const res = await fetchWithAuth(`/vulnerabilities/software/${encodeURIComponent(groupKey)}`);
  if (!res.ok) throw await failedRead(res, 'software group');
  const body = (await res.json()) as SoftwareGroupDetail;
  listIn(body.devices, 'devices of the software group');
  listIn(body.cves, 'CVEs of the software group');
  return body;
}

/** Drawer drill-down: one device's findings within a software group (#2262). */
export async function fetchSoftwareGroupDeviceFindings(groupKey: string, deviceId: string): Promise<GroupFinding[]> {
  const res = await fetchWithAuth(
    `/vulnerabilities/software/${encodeURIComponent(groupKey)}/devices/${encodeURIComponent(deviceId)}`,
  );
  if (!res.ok) throw await failedRead(res, 'device findings');
  const body = (await res.json()) as Partial<SoftwareGroupDeviceFindings>;
  return listIn(body.findings, 'device findings');
}

export async function fetchVulnStats(): Promise<FleetVulnStats> {
  const res = await fetchWithAuth('/vulnerabilities/stats');
  if (!res.ok) throw await failedRead(res, 'vulnerability stats');
  return res.json() as Promise<FleetVulnStats>;
}

export async function fetchCveDevices(cveId: string): Promise<CveDevicesPayload> {
  const res = await fetchWithAuth(`/vulnerabilities/${encodeURIComponent(cveId)}/devices`);
  if (!res.ok) throw await failedRead(res, 'CVE details');
  const body = (await res.json()) as CveDevicesPayload;
  listIn(body.findings, 'findings of the CVE');
  return body;
}

// ---- Bulk chunking (#3694) ----

/**
 * Mirrors the server's `deviceVulnerabilityIds` cap (`routes/vulnerabilities.ts`,
 * `.max(200)` on remediate / bulk accept-risk / bulk mitigate / tickets).
 *
 * The cap is a request-size bound, not a product limit: a 576-finding selection
 * becomes three sequential requests rather than one guaranteed `Too big: expected
 * array to have <=200 items`. `remediateVulnerabilities` batches its reads per
 * request and queues one install per (device, patch) (#7071).
 */
const BULK_ID_LIMIT = 200;

function chunkIds(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += BULK_ID_LIMIT) out.push(ids.slice(i, i + BULK_ID_LIMIT));
  return out;
}

interface ChunkedSpec<T> {
  /** Sends ONE batch, without a success message: this helper shows a single one
   *  for the whole run. */
  send: (batch: string[]) => Promise<T>;
  empty: T;
  merge: (acc: T, next: T) => T;
  /** The message of a run whose batches all succeeded. */
  done: (merged: T) => Parameters<typeof showToast>[0];
  /** Partial-progress copy when a later batch fails mid-run. Must describe the
   *  merged total as a CONFIRMED LOWER BOUND, never as an exact applied count —
   *  see runChunked. */
  partial: (merged: T, done: number, total: number) => string;
}

/**
 * Runs an id-capped bulk action, batching only when it has to.
 *
 * At or under the cap this is a single request. Above the cap the batches run
 * SEQUENTIALLY (parallel would multiply the per-finding server work the cap
 * exists to bound) and a single merged toast replaces N per-batch ones.
 *
 * If a later batch fails, the batches that already landed are real work the
 * operator must know about: runAction has toasted the server's reason, and this
 * adds the scope — which is distinct information, not a duplicate.
 *
 * Two things that message must NOT overclaim:
 *
 * 1. The merged total is a CONFIRMED LOWER BOUND, not the applied total. The
 *    failing batch can still have done work before it failed —
 *    `remediateVulnerabilities` queues each install before the awaited event
 *    publication, so a throw there leaves commands queued that no response ever
 *    reported. A lost HTTP response is ambiguous the same way.
 * 2. What a retry does. For remediation the server attaches a re-sent finding
 *    to an install of the same (device, patch) that is still pending or sent,
 *    under a per-(device, patch) lock so overlapping requests collapse too, and lists
 *    it in `alreadyQueued` (#7071, #3750). A command that has already FAILED is
 *    not reused — re-queueing it is the point of a retry. A completed install
 *    stops producing a target once the agent's post-install patch rescan moves
 *    that device_patches row off `pending` (every candidate query requires
 *    `pending`); the finding itself stays open until the next correlation pass,
 *    but a retry skips it as having no available patch rather than re-queueing.
 *    Accept/mitigate are state-writes and tolerate a retry.
 */
async function runChunked<T>(ids: string[], spec: ChunkedSpec<T>): Promise<T> {
  const batches = chunkIds(ids);
  if (batches.length <= 1) {
    const result = await spec.send(ids);
    showToast(spec.done(result));
    return result;
  }

  let merged = spec.empty;
  for (let i = 0; i < batches.length; i++) {
    try {
      merged = spec.merge(merged, await spec.send(batches[i]!));
    } catch (err) {
      const done = batches.slice(0, i).reduce((n, b) => n + b.length, 0);
      showToast({ message: spec.partial(merged, done, ids.length), type: 'error' });
      throw err;
    }
  }
  showToast(spec.done(merged));
  return merged;
}

// ---- Mutations (all wrapped in runAction so every outcome surfaces a toast) ----

/**
 * Remediation outcome copy. Leads with INSTALLS (#9533): one install_patches
 * command commonly covers several CVEs on a device, so "3 remediations
 * scheduled" overstated a single install. A replayed/retried selection
 * collapses onto installs still queued (#3750); say how many findings did, so
 * the count is not read as new installs.
 */
export const remediateSummary = (d: RemediateResult): string => {
  if (d.scheduled === 0) return withSkipped(i18n.t('vulnerabilities:outcome.nothingScheduled'), d.skipped);
  const scheduled = i18n.t('vulnerabilities:outcome.scheduled', {
    count: d.installs,
    findings: i18n.t('vulnerabilities:outcome.findings', { count: d.scheduled }),
  });
  const head = d.alreadyQueued.length > 0
    ? i18n.t('vulnerabilities:outcome.withQueued', { text: scheduled, count: d.alreadyQueued.length })
    : scheduled;
  return withSkipped(head, d.skipped);
};

/** Where the scheduled installs wait: the Patches tab of the device they are for. */
function remediateToast(d: RemediateResult, deviceIds: string[] | undefined): Parameters<typeof showToast>[0] {
  const message = remediateSummary(d);
  if (d.scheduled === 0) return { type: 'warning', message };
  const devices = new Set(deviceIds);
  if (devices.size === 0) return { type: 'success', message };
  if (devices.size > 1) return { type: 'success', message, detail: i18n.t('vulnerabilities:outcome.installsWait') };
  const [deviceId] = devices;
  return {
    type: 'success',
    message,
    action: {
      label: i18n.t('vulnerabilities:outcome.openInstalls'),
      onClick: () => void navigateTo(`/devices/${encodeURIComponent(deviceId!)}#patches`),
    },
  };
}

/** What `remediateVuln` would do now, for the text of the confirmation. Queues nothing. */
export async function previewRemediateVuln(deviceVulnerabilityIds: string[], orgId?: string): Promise<RemediatePreview> {
  const merged: RemediatePreview = { scheduled: 0, installs: 0, deviceIds: [], skipped: [] };
  for (const batch of chunkIds(deviceVulnerabilityIds)) {
    const res = await fetchForOrg(orgId, '/vulnerabilities/remediate/preview', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ deviceVulnerabilityIds: batch }),
    });
    if (!res.ok) throw await failedRead(res, 'remediation preview');
    const part = (await res.json()) as RemediatePreview;
    merged.scheduled += part.scheduled;
    merged.installs += part.installs;
    merged.deviceIds = [...new Set([...merged.deviceIds, ...listIn(part.deviceIds, 'devices of the remediation preview')])];
    merged.skipped.push(...listIn(part.skipped, 'skipped findings of the remediation preview'));
  }
  return merged;
}

/** `deviceIds`: the devices of the findings, so that the message can lead to where the installs wait. */
export async function remediateVuln(deviceVulnerabilityIds: string[], orgId?: string, deviceIds?: string[]): Promise<RemediateResult> {
  return runChunked<RemediateResult>(deviceVulnerabilityIds, {
    send: (batch) =>
      runAction<RemediateResult>({
        request: () =>
          fetchForOrg(orgId, '/vulnerabilities/remediate', {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ deviceVulnerabilityIds: batch }),
          }),
        errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.scheduleRemediation'),
        parseSuccess: (data) => {
          const d = data as { scheduled?: number; installs?: number; alreadyQueued?: string[]; skipped?: SkippedItem[] };
          const scheduled = d.scheduled ?? 0;
          // A pre-#9533 API has no `installs`; one per finding is its old claim.
          return { scheduled, installs: d.installs ?? scheduled, alreadyQueued: d.alreadyQueued ?? [], skipped: d.skipped ?? [] };
        },
      }),
    empty: { scheduled: 0, installs: 0, alreadyQueued: [], skipped: [] },
    merge: (a, b) => ({
      scheduled: a.scheduled + b.scheduled,
      // A (device, patch) whose findings straddle two batches is counted by
      // both (the later batch reuses the install), so on the >200-finding path
      // this can over-count installs slightly. Toast copy only.
      installs: a.installs + b.installs,
      alreadyQueued: [...a.alreadyQueued, ...b.alreadyQueued],
      skipped: [...a.skipped, ...b.skipped],
    }),
    done: (d) => remediateToast(d, deviceIds),
    partial: (d, done, total) => i18n.t('vulnerabilities:outcome.partialRemediate', { done, total, scheduled: d.scheduled }),
  });
}

export async function acceptVulnRisk(
  id: string,
  body: { reason: string; acceptedUntil: string },
  orgId?: string,
): Promise<void> {
  await runAction({
    request: () =>
      fetchForOrg(orgId, `/vulnerabilities/${id}/accept-risk`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      }),
    errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.acceptRisk'),
    successMessage: i18n.t('vulnerabilities:outcome.riskAccepted'),
  });
}

export async function mitigateVuln(id: string, body: { note: string }, orgId?: string): Promise<void> {
  await runAction({
    request: () =>
      fetchForOrg(orgId, `/vulnerabilities/${id}/mitigate`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      }),
    errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.mitigate'),
    successMessage: i18n.t('vulnerabilities:outcome.markedMitigated'),
  });
}

export async function reopenVuln(id: string, orgId?: string): Promise<void> {
  await runAction({
    request: () =>
      fetchForOrg(orgId, `/vulnerabilities/${id}/reopen`, {
        method: 'POST',
      }),
    errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.reopen'),
    successMessage: i18n.t('vulnerabilities:outcome.reopened'),
  });
}

// ---- Mutations: bulk fleet actions ----

/** `success` is AND-ed: one failed batch must not be masked by later successes. */
function mergeBulk(a: BulkActionResult, b: BulkActionResult): BulkActionResult {
  return { success: a.success && b.success, succeeded: a.succeeded + b.succeeded, skipped: [...a.skipped, ...b.skipped] };
}

function parseBulk(data: unknown): BulkActionResult {
  const d = data as Partial<BulkActionResult>;
  return { success: d.success ?? false, succeeded: d.succeeded ?? 0, skipped: d.skipped ?? [] };
}

export async function bulkAcceptVulnRisk(
  deviceVulnerabilityIds: string[],
  payload: { reason: string; acceptedUntil: string },
): Promise<BulkActionResult> {
  return runChunked<BulkActionResult>(deviceVulnerabilityIds, {
    send: (batch) =>
      runAction<BulkActionResult>({
        request: () =>
          fetchWithAuth('/vulnerabilities/bulk/accept-risk', {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ deviceVulnerabilityIds: batch, ...payload }),
          }),
        errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.acceptRisk'),
        parseSuccess: parseBulk,
      }),
    empty: { success: true, succeeded: 0, skipped: [] },
    merge: mergeBulk,
    done: (d) => ({ type: 'success', message: bulkSummary('accepted', d.succeeded, d.skipped) }),
    partial: (d, done, total) => i18n.t('vulnerabilities:outcome.partialAccepted', { done, total, succeeded: d.succeeded }),
  });
}

export async function bulkMitigateVulns(
  deviceVulnerabilityIds: string[],
  payload: { note: string },
): Promise<BulkActionResult> {
  return runChunked<BulkActionResult>(deviceVulnerabilityIds, {
    send: (batch) =>
      runAction<BulkActionResult>({
        request: () =>
          fetchWithAuth('/vulnerabilities/bulk/mitigate', {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ deviceVulnerabilityIds: batch, ...payload }),
          }),
        errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.mitigate'),
        parseSuccess: parseBulk,
      }),
    empty: { success: true, succeeded: 0, skipped: [] },
    merge: mergeBulk,
    done: (d) => ({ type: 'success', message: bulkSummary('mitigated', d.succeeded, d.skipped) }),
    partial: (d, done, total) => i18n.t('vulnerabilities:outcome.partialMitigated', { done, total, succeeded: d.succeeded }),
  });
}

export async function createVulnTicket(
  deviceVulnerabilityIds: string[],
  payload: { title: string; priority: VulnTicketPriority; note?: string },
): Promise<VulnTicketResult> {
  // DELIBERATELY NOT CHUNKED (#3694). The server groups the findings by org and
  // creates ONE ticket per org. Splitting a 576-finding selection into three
  // requests would create THREE tickets per org, which is a different outcome
  // from what the operator asked for, not a transparent fix — so batching here
  // would trade a loud error for silently wrong data. Fail fast with copy that
  // says what to do instead of the raw `Too big: expected array to have <=200
  // items`. Raising the server cap for this one route, or having it accept a
  // batch token and append to an existing ticket, is a maintainer call.
  if (deviceVulnerabilityIds.length > BULK_ID_LIMIT) {
    const msg = i18n.t('vulnerabilities:outcome.tooManyForTicket', { limit: BULK_ID_LIMIT, count: deviceVulnerabilityIds.length });
    showToast({ message: msg, type: 'error' });
    throw new ActionError(msg, 0);
  }

  return runAction<VulnTicketResult>({
    request: () =>
      fetchWithAuth('/vulnerabilities/tickets', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ deviceVulnerabilityIds, ...payload }),
      }),
    errorFallback: i18n.t('vulnerabilities:cveDrawer.errors.createTicket'),
    // The server builds each org's device/CVE description itself, one ticket per
    // org. Surface both the created count AND any per-org skips (SF#1) so a
    // partial success (e.g. access denied on some orgs) is never silent. When
    // ALL orgs are skipped the server returns success:false and runAction
    // surfaces its message instead — this only runs on success.
    successMessage: (d) => withSkipped(i18n.t('vulnerabilities:outcome.ticketsCreated', { count: d.tickets.length }), d.skipped),
    parseSuccess: (data) => {
      const d = data as Partial<VulnTicketResult>;
      return { success: d.success ?? false, tickets: d.tickets ?? [], skipped: d.skipped ?? [] };
    },
  });
}
