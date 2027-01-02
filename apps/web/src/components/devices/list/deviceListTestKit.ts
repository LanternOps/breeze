/**
 * Test helpers for the device list suites: summary rows and a fake
 * `fetchWithAuth` that answers the list's endpoints. Test-only; no JSX.
 */
import type { DeviceListQuery, DeviceRowClass, DeviceSummary } from '@breeze/shared';
import type { Mock } from 'vitest';

export function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

export function summary(n: number, overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  const id = uuid(n);
  const cls: DeviceRowClass = overrides.class ?? 'agent';
  return {
    rowId: `${cls}:${id}`,
    id,
    class: cls,
    orgId: 'org-1',
    orgName: 'Org One',
    siteId: 'site-1',
    siteName: 'Main',
    agentId: `agent-${n}`,
    hostname: `host-${n}`,
    displayName: null,
    status: 'online',
    os: 'windows',
    osVersion: '11',
    osBuild: null,
    architecture: null,
    deviceRole: 'workstation',
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: null,
    ramPercent: null,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...overrides,
  } as DeviceSummary;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export interface ServedPage {
  rows: DeviceSummary[];
  total: number;
  classCounts?: Record<DeviceRowClass, number>;
}

export interface FakeServer {
  /** Every `POST /devices/query` body, in order. */
  queries: DeviceListQuery[];
  /** Every request to any other path: url and parsed JSON body. */
  calls: Array<{ url: string; body: unknown }>;
}

/**
 * Answers `POST /devices/query` with `pageFor(query)` and any other path with
 * `other(url, body)` (a 404 when it returns undefined).
 */
export function serveDeviceList(
  fetchMock: Mock,
  /** A Response is sent as it is (a refusal). */
  pageFor: (q: DeviceListQuery) => ServedPage | Response,
  other: (url: string, body: unknown) => Response | undefined | Promise<Response | undefined> = () => undefined,
): FakeServer {
  const server: FakeServer = { queries: [], calls: [] };
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
    if (url === '/devices/query') {
      const query = body as DeviceListQuery;
      server.queries.push(query);
      const served = pageFor(query);
      if (served instanceof Response) return served;
      const { rows, total, classCounts } = served;
      return json({
        data: rows,
        pagination: { page: query.page, pageSize: query.pageSize, total },
        ...(classCounts ? { classCounts } : {}),
        appliedSort: query.sort ?? null,
        evaluatedAt: new Date(0).toISOString(),
      });
    }
    server.calls.push({ url, body });
    return (await other(url, body)) ?? json({ error: 'not found' }, 404);
  });
  return server;
}
