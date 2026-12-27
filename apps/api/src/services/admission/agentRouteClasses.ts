/**
 * W08 — which agent requests may be refused under load, and how.
 *
 * protected: never shed. Heartbeats (the agent's watchdog restarts it after
 *   3 min without a 200 — agent/internal/config/config.go:391), recovery
 *   (commands, results, token rotation, uninstall), loss-sensitive uploads
 *   (eventlogs: the collector cursor advances at collect, so a failed send is
 *   lost for good), interactive or in-progress work (elevation, backup storage
 *   sessions, winget bootstrap) and user-JWT admin routes.
 * standard: shed at level 2+. Periodic status; the agent drops, requeues or
 *   resends next cycle (monitoring-results gaps are an accepted loss).
 * bulk: shed at level 1+, and capped in flight at every level in enforce mode.
 *   Inventory snapshots, samples, logs and UniFi traffic.
 *
 * Keys are `METHOD /pattern` exactly as the core agent router registers them;
 * agentRouteClasses.test.ts fails on any registered `/:id/` endpoint missing
 * here, and on any entry here that is not registered. Routes OUTSIDE `/:id/`
 * (enroll, renew-cert, downloads, org settings) and other agent mounts
 * (extension gateway, ee/workspace crawl-config) are not classified and are
 * never shed in W08.
 */
export type AdmissionClass = 'protected' | 'standard' | 'bulk' | 'ws_upgrade';
type RouteClass = Exclude<AdmissionClass, 'ws_upgrade'>;

export interface ClassifiedRequest {
  cls: AdmissionClass;
  /** `METHOD /:id/...` key from the table (or `GET /:id/ws`). */
  key: string;
  /** Route template used as the metrics/log label. Never contains request data. */
  label: string;
}

export const AGENT_ROUTE_ADMISSION_CLASSES: Readonly<Record<string, RouteClass>> = Object.freeze({
  // protected
  'POST /:id/heartbeat': 'protected',
  // #4618: the in-progress isolation probe must reach the control plane under load.
  'POST /:id/isolation/:isolationId/verify': 'protected',
  'GET /:id/commands': 'protected',
  'POST /:id/commands/:commandId/result': 'protected',
  'POST /:id/commands/:commandId/pam-observations': 'protected',
  'POST /:id/pam/reconciliation-bindings': 'protected',
  'POST /:id/pam/elevation-unable': 'protected',
  'POST /:id/rotate-token': 'protected',
  'POST /:id/rotate-token/confirm': 'protected',
  // Interactive credential issuance and session-end revocation, like token rotation.
  'POST /:id/assist-credentials': 'protected',
  'POST /:id/assist-credentials/revoke': 'protected',
  'POST /:id/uninstall-intent': 'protected',
  'POST /:id/elevation-requests': 'protected',
  // #8971: the user's decline of a pending elevation. Interactive and
  // security-relevant (it closes a request a technician could still approve);
  // the agent retries, but a shed call keeps the request approvable meanwhile.
  'POST /:id/elevation-requests/:requestId/withdraw': 'protected',
  // #11065: the post-reboot BitLocker/BIOS check after a vendor update. Once per
  // run and 4 KiB at most, and not periodic: there is no next cycle to resend it
  // in, so a shed report would leave the protection-still-suspended alert
  // unresolved (the agent sender, W02, is not built yet).
  'PUT /:id/oem-updates/verification': 'protected',
  'PUT /:id/eventlogs': 'protected',
  'GET /:id/winget-bootstrap/manifest': 'protected',
  'GET /:id/winget-bootstrap/file/:name': 'protected',
  'POST /:id/storage-sessions/:sessionId/:op': 'protected',
  'GET /:id/storage-sessions/:sessionId/object': 'protected',
  'POST /:id/approve': 'protected',
  'POST /:id/deny': 'protected',
  // Reinstall reattach (#8318 §6.3, §6.4): one exchange per human-authorized
  // reattach, rate-limited on their own, inside a 15-minute staged window a
  // shed request could run out (the intent then expires and a human must
  // request again). Recovery work, like token rotation.
  'POST /:id/rebind': 'protected',
  'POST /:id/rebind-confirm': 'protected',
  // standard
  'GET /:id/config': 'standard',
  'PUT /:id/monitoring-results': 'standard',
  'PUT /:id/security/status': 'standard',
  'PUT /:id/security/detections': 'standard',
  'PUT /:id/management/posture': 'standard',
  'PUT /:id/security/recovery-keys': 'standard',
  // YARA bundle fetch (#6263 W03a): once per rule-set version (the agent caches
  // compiled rules); a refused fetch is a per-set error on that scan, never a
  // failed scan, and the next scan retries.
  'GET /:id/yara/rule-sets/:ruleSetId/:version': 'standard',
  // Prompt logo (#10190 W03): read-only, at most 256 KB, fetched once per
  // logo sha (the agent caches it); a shed fetch only delays the logo, the
  // prompt still draws with the MSP name, and the agent retries.
  'GET /:id/prompt-identity/logo': 'standard',
  'GET /:id/prompt-identity/tray-icon': 'standard',
  'PUT /:id/sessions': 'standard',
  'PUT /:id/changes': 'standard',
  'PUT /:id/patches': 'standard',
  'PUT /:id/patches/pending': 'standard',
  'PUT /:id/patches/installed': 'standard',
  'PUT /:id/hardware-health': 'standard',
  'PUT /:id/time-status': 'standard',
  'PUT /:id/wake-status': 'standard',
  'PUT /:id/peripherals/events': 'standard',
  'POST /:id/boot-performance': 'standard',
  'POST /:id/reliability': 'standard',
  'POST /:id/topology/adjacency': 'standard',
  // Periodic workload report (added after the plan baseline); no agent sender yet.
  'PUT /:id/workloads': 'standard',
  // Endpoint-messaging receipts (#8741): small, user-attested; the agent keeps
  // sticky messages and re-reports, so shedding at level 2+ loses nothing.
  'POST /:id/message-events': 'standard',
  // TPM EK collection (#8318 T1): best-effort, two small calls at most once
  // per process per 7 days; a shed attempt is retried at the next hardware send.
  'POST /:id/attestation/challenge': 'standard',
  'POST /:id/attestation/complete': 'standard',
  // bulk
  'PUT /:id/hardware': 'bulk',
  'PUT /:id/software': 'bulk',
  'PUT /:id/disks': 'bulk',
  'PUT /:id/network': 'bulk',
  'PUT /:id/connections': 'bulk',
  'PUT /:id/warranty-info': 'bulk',
  'PUT /:id/registry-state': 'bulk',
  'PUT /:id/config-state': 'bulk',
  'POST /:id/process-sample': 'bulk',
  'POST /:id/logs': 'bulk',
  'GET /:id/unifi-collectors': 'bulk',
  'POST /:id/unifi-telemetry': 'bulk',
});

export const AGENT_WS_UPGRADE_ROUTE = '/api/v1/agent-ws/:id/ws';
const AGENT_ROUTE_MOUNT = '/api/v1/agents';

/**
 * Largest `Retry-After` (seconds) any agent-route source may emit. W09 agents
 * honour a loop-level `Retry-After` with x1.3 jitter, capped at 300 s, so
 * 300 / 1.3 = 230. Pinned by retryAfterCeiling.contract.test.ts. Exempt: the
 * mTLS cert-renew routes (raw renewal client ignores the header, W09 A13).
 */
export const AGENT_RETRY_AFTER_MAX_SECONDS = 230;

/**
 * Retry-After ranges (seconds), jittered uniformly per response. Shipped
 * (pre-W09) agents treat any value >= 30 as "one attempt this cycle"
 * (httputil callers run under typical 15–30 s caller contexts). W09 agents
 * wait out the first-reconnect window (30 s) and honour a loop-level
 * Retry-After, jittered x1.3 and capped at 300 s, so every range here stays
 * <= AGENT_RETRY_AFTER_MAX_SECONDS. Cert-renew routes are exempt (raw client).
 */
export const RETRY_AFTER_SECONDS: Readonly<Record<'bulk' | 'standard', readonly [number, number]>> = Object.freeze({
  bulk: [120, 180] as const,
  standard: [60, 90] as const,
});

export const RETRY_AFTER_OVERRIDES: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  // The log shipper sleeps Retry-After with no context and Stop() waits for it
  // (see the Retry-After handling in agent/internal/logging/shipper.go): keep it short.
  'POST /:id/logs': [2, 4] as const,
  // Raw Do, no retry; cadence is 30 s while collectors exist and ~15 min when
  // idle (agent/internal/unifi/collector_schedule.go): the value only matters to W09 agents,
  // which honour it at loop level.
  'GET /:id/unifi-collectors': [30, 45] as const,
});

export const WS_RETRY_AFTER_BOUNDS = [5, 120] as const;

interface Template {
  method: string;
  tail: readonly string[];
  key: string;
  cls: RouteClass;
  label: string;
}

const TEMPLATES: readonly Template[] = Object.entries(AGENT_ROUTE_ADMISSION_CLASSES).map(([key, cls]) => {
  const space = key.indexOf(' ');
  const pattern = key.slice(space + 1);
  return {
    method: key.slice(0, space),
    tail: pattern.split('/').slice(2),
    key,
    cls,
    label: `${AGENT_ROUTE_MOUNT}${pattern}`,
  };
});

/**
 * O(table) with no allocation beyond one split: runs on every request before
 * anything else. Exact shapes only — an empty segment (trailing or doubled
 * slash) or an unknown action returns null, which the middleware admits.
 */
export function classifyAgentRequest(method: string, path: string): ClassifiedRequest | null {
  const segments = path.split('/');
  if (segments.length < 6 || segments[0] !== '' || segments[1] !== 'api' || segments[2] !== 'v1') return null;
  for (let i = 1; i < segments.length; i += 1) {
    if (segments[i]!.length === 0) return null;
  }
  if (segments[3] === 'agent-ws') {
    return method === 'GET' && segments.length === 6 && segments[5] === 'ws'
      ? { cls: 'ws_upgrade', key: 'GET /:id/ws', label: AGENT_WS_UPGRADE_ROUTE }
      : null;
  }
  if (segments[3] !== 'agents') return null;
  const tail = segments.slice(5);
  for (const template of TEMPLATES) {
    if (template.method !== method || template.tail.length !== tail.length) continue;
    let match = true;
    for (let i = 0; i < tail.length; i += 1) {
      const expected = template.tail[i]!;
      if (!expected.startsWith(':') && expected !== tail[i]) {
        match = false;
        break;
      }
    }
    if (match) return { cls: template.cls, key: template.key, label: template.label };
  }
  return null;
}

export function retryAfterRange(req: ClassifiedRequest): readonly [number, number] {
  const override = RETRY_AFTER_OVERRIDES[req.key];
  if (override) return override;
  if (req.cls === 'bulk' || req.cls === 'standard') return RETRY_AFTER_SECONDS[req.cls];
  return WS_RETRY_AFTER_BOUNDS;
}
