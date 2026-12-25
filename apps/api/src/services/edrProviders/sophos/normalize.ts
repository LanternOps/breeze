import type { EdrDetectionStatus, EdrEndpointHealth, EdrEndpointType, EdrIsolationState, EdrOsPlatform, EdrSeverity, EdrTenantInactiveStatus } from '@breeze/shared';
import { normalizeMacs, parseVendorDate } from '../normalize';
import type { EdrDetectionFullUpdate, VendorEdrDetection, VendorEdrEndpoint, VendorEdrTenant } from '../types';
import { SOPHOS_TENANT_ORIGIN, type SophosAlert, type SophosEndpoint, type SophosTenant } from './client';

/*
 * Sophos Central -> Breeze normalization. Pure. `raw` and `details` are explicit
 * projections: a person or a device user in a Sophos record is never copied.
 */

const OS_PLATFORM: Readonly<Record<string, EdrOsPlatform>> = { windows: 'windows', macOS: 'macos', linux: 'linux' };
const HEALTH: Readonly<Record<string, EdrEndpointHealth>> = { good: 'healthy', suspicious: 'degraded', bad: 'unhealthy' };
const ISOLATION: Readonly<Record<string, EdrIsolationState>> = { isolated: 'isolated', notIsolated: 'not_isolated' };
const SEVERITY: Readonly<Record<string, EdrSeverity>> = { high: 'high', medium: 'medium', low: 'low' };
const AGENT_VERSION_PRODUCTS = ['coreAgent', 'endpointProtection', 'interceptX'] as const;
const MAX_TITLE = 500;

/**
 * Every value of the `category` enum in Sophos's common-v1 spec. `threat` becomes a
 * detection; `operational` is dropped (endpoint health and isolation state come from
 * inventory). [U] The owner lab corrects the judgement calls: security,
 * applicationControl, endpointFirewall, forensicSnapshot.
 */
export const SOPHOS_ALERT_CATEGORY_CLASS = {
  malware: 'threat',
  pua: 'threat',
  runtimeDetections: 'threat',
  criticalAttackWarning: 'threat',
  mtr: 'threat',
  downloadReputation: 'threat',
  appReputation: 'threat',
  blockListed: 'threat',
  adSync: 'operational',
  applicationControl: 'operational',
  azure: 'operational',
  connectivity: 'operational',
  credentialManager: 'operational',
  cswitch: 'operational',
  cwg: 'operational',
  denc: 'operational',
  deviceAndPlatformHealth: 'operational',
  dnsProtectionLocation: 'operational',
  endpointFirewall: 'operational',
  fenc: 'operational',
  forensicSnapshot: 'operational',
  general: 'operational',
  integrations: 'operational',
  isolation: 'operational',
  mobiles: 'operational',
  policy: 'operational',
  protection: 'operational',
  security: 'operational',
  smc: 'operational',
  systemHealth: 'operational',
  uav: 'operational',
  uncategorized: 'operational',
  updating: 'operational',
  utm: 'operational',
  virt: 'operational',
  wireless: 'operational',
  xgEmail: 'operational',
  ztnaAuthentication: 'operational',
  ztnaGateway: 'operational',
  ztnaResource: 'operational',
} as const satisfies Readonly<Record<string, 'threat' | 'operational'>>;

export type SophosAlertCategory = keyof typeof SOPHOS_ALERT_CATEGORY_CLASS;

function lookup<T>(table: Readonly<Record<string, T>>, key: string | null | undefined): T | undefined {
  return key != null && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** A region origin Breeze may call, or null. */
export function validTenantOrigin(host: string | null | undefined): string | null {
  return host != null && SOPHOS_TENANT_ORIGIN.test(host) ? host : null;
}

/** A status Sophos adds later is read as served: an unanswered call says more than a silent skip. */
const INACTIVE: Readonly<Record<string, EdrTenantInactiveStatus>> = { suspended: 'suspended', cancelled: 'cancelled', canceled: 'cancelled' };

export function toVendorTenant(t: SophosTenant, parentId: string | null): VendorEdrTenant {
  return {
    vendorTenantId: t.id,
    name: t.showAs?.trim() || t.name?.trim() || t.id,
    parentId,
    tenantType: 'tenant',
    externalCode: null, // Sophos has no such field: mapping is by name suggestion or by hand
    apiHost: validTenantOrigin(t.apiHost),
    inactive: lookup(INACTIVE, t.status?.trim().toLowerCase()),
  };
}

function endpointType(e: SophosEndpoint): EdrEndpointType {
  if (e.os?.isServer === true || e.type === 'server') return 'server';
  return e.type === 'computer' ? 'workstation' : 'unknown';
}

function agentVersion(e: SophosEndpoint): string | null {
  for (const code of AGENT_VERSION_PRODUCTS) {
    const version = e.assignedProducts?.find((p) => p.code === code)?.version;
    if (version) return version;
  }
  return null;
}

export function toVendorEndpoint(e: SophosEndpoint, vendorTenantId: string): VendorEdrEndpoint {
  const hostname = e.hostname?.trim() || null;
  return {
    vendorEndpointId: e.id,
    vendorTenantId,
    hostname,
    fqdn: hostname?.includes('.') ? hostname : null,
    serialNumber: e.serialNumber ?? null, // Macs only: stored, never a matching identifier
    macAddresses: normalizeMacs(e.macAddresses),
    ipAddresses: [...(e.ipv4Addresses ?? []), ...(e.ipv6Addresses ?? [])],
    osPlatform: lookup(OS_PLATFORM, e.os?.platform) ?? 'other',
    osName: e.os?.name ?? null,
    endpointType: endpointType(e),
    agentVersion: agentVersion(e),
    health: lookup(HEALTH, e.health?.overall) ?? 'unknown',
    online: e.online ?? null,
    isolationState: lookup(ISOLATION, e.isolation?.status) ?? 'unknown',
    tamperProtection: e.tamperProtectionEnabled ?? null,
    policyName: e.group?.name ?? null,
    lastSeenAt: parseVendorDate(e.lastSeenAt),
    raw: {
      type: e.type ?? null,
      healthOverall: e.health?.overall ?? null,
      isolation: {
        status: e.isolation?.status ?? null,
        adminIsolated: e.isolation?.adminIsolated ?? null,
        selfIsolated: e.isolation?.selfIsolated ?? null,
      },
      products: (e.assignedProducts ?? []).map((p) => ({ code: p.code ?? null, version: p.version ?? null })),
      tamperProtectionSupported: e.tamperProtectionSupported ?? null,
    },
  };
}

export function isKnownAlertCategory(category: string | null | undefined): boolean {
  return lookup<string>(SOPHOS_ALERT_CATEGORY_CLASS, category) !== undefined;
}

/** A category Sophos adds later is kept as a detection: visible beats silently dropped. */
export function alertDisposition(a: SophosAlert): 'detection' | 'skip_operational' | 'skip_product' {
  if (a.product !== 'endpoint' && a.product !== 'server') return 'skip_product';
  return lookup<string>(SOPHOS_ALERT_CATEGORY_CLASS, a.category) === 'operational' ? 'skip_operational' : 'detection';
}

/** What the alert's own `status` says. `unstated` = Sophos sent none, so only its absence can close it. */
export function alertState(a: SophosAlert): 'open' | 'closed' | 'unstated' | 'unrecognised' {
  const status = a.status?.trim().toLowerCase();
  if (!status) return 'unstated';
  return status === 'open' || status === 'closed' ? status : 'unrecognised';
}

/** The status columns both writers share. `closedAt`: null = open, undefined = closed at a time Sophos did not send. */
function statusOf(a: SophosAlert): { status: EdrDetectionStatus; vendorStatus: string; closedAt: Date | null | undefined; lastVendorUpdateAt: Date | null } {
  const state = alertState(a);
  const updatedAt = parseVendorDate(a.updatedAt);
  return {
    status: state === 'closed' ? 'resolved' : 'open', // a listed alert is open unless it says otherwise
    vendorStatus: state === 'unrecognised' ? a.status!.trim() : state === 'closed' ? 'closed' : 'open',
    closedAt: state === 'closed' ? updatedAt ?? undefined : null,
    lastVendorUpdateAt: updatedAt ?? parseVendorDate(a.raisedAt),
  };
}

export function toVendorDetection(a: SophosAlert, vendorTenantId: string): VendorEdrDetection {
  const { status, vendorStatus, closedAt, lastVendorUpdateAt } = statusOf(a);
  const agent = a.managedAgent;
  return {
    vendorDetectionId: a.id,
    vendorKind: 'alert',
    vendorTenantId,
    vendorEndpointId: agent?.id && (agent.type === 'computer' || agent.type === 'server') ? agent.id : null,
    severity: lookup(SEVERITY, a.severity) ?? 'unknown',
    vendorSeverity: a.severity ?? null,
    status,
    vendorStatus,
    title: a.description?.slice(0, MAX_TITLE) ?? null,
    category: a.category ?? null,
    threatName: null,
    filePath: null,
    processName: null,
    mitreTechniques: [],
    detectedAt: parseVendorDate(a.raisedAt),
    resolvedAt: closedAt,
    lastVendorUpdateAt,
    details: {
      product: a.product ?? null,
      type: a.type ?? null,
      allowedActions: a.allowedActions ?? [],
      vendorGroupKey: a.groupKey ?? null,
    },
    vendorRef: null,
    // Sophos's groupKey gathers SIMILAR alerts that are separate objects. Ours means one vendor
    // object across several devices and drives incident-group authorization, so it stays null.
    groupKey: null,
  };
}

/** `now` stands in for a closing time Sophos did not send. */
export function toStatusUpdate(a: SophosAlert, now: Date): EdrDetectionFullUpdate {
  const { status, vendorStatus, closedAt, lastVendorUpdateAt } = statusOf(a);
  return {
    kind: 'full',
    vendorDetectionId: a.id,
    vendorKind: 'alert',
    status,
    vendorStatus,
    severity: lookup(SEVERITY, a.severity) ?? 'unknown',
    vendorSeverity: a.severity ?? null,
    resolvedAt: closedAt === undefined ? now : closedAt,
    lastVendorUpdateAt,
  };
}
