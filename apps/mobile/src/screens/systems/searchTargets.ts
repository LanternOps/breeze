import { mapStatus, type Alert, type AlertStatus, type Device } from '../../services/api';
import type { MobileSearchResult } from '../../services/search';

/**
 * What a search result hands to the page it opens. Each page reads the server's
 * copy at once; until then it shows these few fields, and a field that is not
 * known stays unknown.
 */
export function alertFromSearch(result: Extract<MobileSearchResult, { kind: 'alert' }>): Alert {
  const { meta } = result;
  const triggered = meta.triggeredAt ?? '';
  return {
    id: result.id,
    title: result.title,
    message: meta.message ?? '',
    severity: meta.severity as Alert['severity'],
    type: 'alert',
    source: meta.source ?? undefined,
    deviceId: meta.deviceId ?? undefined,
    deviceName: meta.deviceName ?? undefined,
    organizationId: meta.orgId,
    status: meta.status as AlertStatus,
    acknowledged: meta.status === 'acknowledged',
    createdAt: triggered,
    updatedAt: triggered,
    metadata: { orgId: meta.orgId, status: meta.status },
  };
}

export function deviceFromSearch(result: Extract<MobileSearchResult, { kind: 'device' }>): Device {
  const { meta } = result;
  const fallbackTime = new Date(0).toISOString();
  return {
    id: result.id,
    name: meta.displayName?.trim() || meta.hostname || result.id,
    hostname: meta.hostname ?? undefined,
    os: meta.osType ?? undefined,
    status: mapStatus(meta.status),
    lastSeen: meta.lastSeenAt ?? undefined,
    organizationId: meta.orgId,
    siteId: meta.siteId ?? undefined,
    siteName: meta.siteName ?? undefined,
    createdAt: fallbackTime,
    updatedAt: fallbackTime,
  };
}
