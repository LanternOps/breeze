/**
 * CIPP Graph alias (CIPP integration, 2026-12-30).
 *
 * "Override BreezeRMM Microsoft Graph Capabilities with CIPP backend": when a
 * partner's CIPP integration has `graph_override` on, every native Microsoft
 * Graph read for that partner's mapped orgs is served from the CIPP backend
 * instead. This is a redirect, not a replacement — the Graph call sites keep
 * their shapes, and CIPP rows (which mirror the Graph schema) are projected
 * through the same per-action field allowlists the executor uses, so nothing
 * downstream can tell the difference except the data source.
 *
 * Actions CIPP cannot answer (mailboxes, sign-ins, sites, the sync walks)
 * return null and fall through to the native Graph path.
 */
import { and, eq, isNull } from 'drizzle-orm';
import {
  M365_READ_ACTION_FIELDS,
  type M365InteractiveReadAction,
  type M365ReadAction,
  type ReadActionResult,
} from '@breeze/shared/m365/readActions';
import { db } from '../db';
import { cippIntegrations, cippTenantMappings } from '../db/schema';
import { fetchCippList, getCippToken } from './cippClient';
import type { DelegantInvokeResult } from './delegantClient';

export type CippOverride = {
  integrationId: string;
  baseUrl: string;
  clientId: string;
  clientSecretEncrypted: string;
  /** The CIPP instance's own AAD tenant (what the token is requested against). */
  aadTenantId: string | null;
  apiScope: string | null;
  /** The mapped customer tenant this org reads through. */
  cippTenantId: string;
  tenantDomain: string | null;
  tenantName: string | null;
  orgId: string;
};

/** Resolve the org's CIPP override: active integration with graph_override on + a mapped, non-ignored tenant. */
export async function resolveCippOverride(orgId: string): Promise<CippOverride | null> {
  const [row] = await db
    .select({
      integrationId: cippIntegrations.id,
      baseUrl: cippIntegrations.baseUrl,
      clientId: cippIntegrations.clientId,
      clientSecretEncrypted: cippIntegrations.clientSecretEncrypted,
      aadTenantId: cippIntegrations.tenantId,
      apiScope: cippIntegrations.apiScope,
      cippTenantId: cippTenantMappings.cippTenantId,
      tenantDomain: cippTenantMappings.cippTenantDomain,
      tenantName: cippTenantMappings.cippTenantName,
      orgId: cippTenantMappings.orgId,
    })
    .from(cippTenantMappings)
    .innerJoin(cippIntegrations, eq(cippTenantMappings.integrationId, cippIntegrations.id))
    .where(and(
      eq(cippTenantMappings.orgId, orgId),
      isNull(cippTenantMappings.ignored),
      eq(cippIntegrations.isActive, true),
      eq(cippIntegrations.graphOverride, true),
    ))
    .limit(1);
  if (!row?.orgId || !row.clientId || !row.clientSecretEncrypted) return null;
  return {
    integrationId: row.integrationId,
    baseUrl: row.baseUrl,
    clientId: row.clientId,
    clientSecretEncrypted: row.clientSecretEncrypted,
    aadTenantId: row.aadTenantId,
    apiScope: row.apiScope,
    cippTenantId: row.cippTenantId,
    tenantDomain: row.tenantDomain,
    tenantName: row.tenantName,
    orgId: row.orgId,
  };
}

type Row = Record<string, unknown>;

function tenantIdOf(t: Row): string {
  return String(t.tenantId ?? t.customerId ?? t.RowKey ?? '');
}

function project(row: Row, fields: readonly string[]): Row {
  const out: Row = {};
  for (const f of fields) if (row[f] !== undefined) out[f] = row[f];
  return out;
}

function collection(items: Row[], truncated = false): ReadActionResult {
  return { success: true, kind: 'collection', items, truncated };
}

function resource(item: Row): ReadActionResult {
  return { success: true, kind: 'resource', resource: item };
}

const notFound: ReadActionResult = { success: false, errorCode: 'graph_not_found' };

async function tokenFor(override: CippOverride): Promise<string> {
  return getCippToken({
    base_url: override.baseUrl,
    client_id: override.clientId,
    client_secret_encrypted: override.clientSecretEncrypted,
    tenant_id: override.aadTenantId,
    api_scope: override.apiScope,
    import_filter: null,
  });
}

async function list(override: CippOverride, path: string): Promise<Row[]> {
  const token = await tokenFor(override);
  return fetchCippList({ base_url: override.baseUrl }, path, token) as Promise<Row[]>;
}

/**
 * Serve one interactive read from CIPP, or null when the action is not
 * aliasable (the caller falls through to native Graph). Never throws: a CIPP
 * transport failure maps to the same failure codes the executor would produce.
 */
export async function cippAliasRead(
  override: CippOverride,
  action: M365ReadAction,
): Promise<ReadActionResult | null> {
  const fields = M365_READ_ACTION_FIELDS[action.type as keyof typeof M365_READ_ACTION_FIELDS];
  try {
    switch (action.type) {
      case 'm365.org.get': {
        const tenants = await list(override, `/api/ListTenants?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const t = tenants.find((x) => tenantIdOf(x) === override.cippTenantId);
        if (!t) return notFound;
        return resource(project({
          id: tenantIdOf(t),
          displayName: t.tenantName ?? override.tenantName ?? tenantIdOf(t),
          verifiedDomains: Array.isArray(t.domains) ? t.domains : [],
          createdDateTime: t.createdOn ?? t.createdDateTime,
        }, fields));
      }
      case 'm365.user.list': {
        const users = await list(override, `/api/ListUsers?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        let items = users.map((u) => project(u, fields));
        if (action.type === 'm365.user.list') {
          const a = action as { search?: string; accountEnabled?: boolean; department?: string; pageSize?: number };
          if (a.search) {
            const s = a.search.toLowerCase();
            items = items.filter((u) => String(u.displayName ?? '').toLowerCase().includes(s) || String(u.userPrincipalName ?? '').toLowerCase().includes(s));
          }
          if (a.accountEnabled !== undefined) items = items.filter((u) => u.accountEnabled === a.accountEnabled);
          if (a.department) items = items.filter((u) => String(u.department ?? '') === a.department);
          if (a.pageSize) items = items.slice(0, a.pageSize);
        }
        return collection(items);
      }
      case 'm365.user.get': {
        const users = await list(override, `/api/ListUsers?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const key = (action as { userIdOrUpn: string }).userIdOrUpn.toLowerCase();
        const u = users.find((x) => String(x.id ?? '').toLowerCase() === key || String(x.userPrincipalName ?? '').toLowerCase() === key);
        if (!u) return notFound;
        return resource(project(u, fields));
      }
      case 'm365.group.list': {
        const groups = await list(override, `/api/ListGroups?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        let items = groups.map((g) => project(g, fields));
        const a = action as { search?: string; pageSize?: number };
        if (a.search) {
          const s = a.search.toLowerCase();
          items = items.filter((g) => String(g.displayName ?? '').toLowerCase().includes(s));
        }
        if (a.pageSize) items = items.slice(0, a.pageSize);
        return collection(items);
      }
      case 'm365.group.get': {
        const groups = await list(override, `/api/ListGroups?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const key = (action as { groupId: string }).groupId.toLowerCase();
        const g = groups.find((x) => String(x.id ?? x.groupId ?? '').toLowerCase() === key);
        if (!g) return notFound;
        return resource(project(g, fields));
      }
      case 'm365.intune.device.list': {
        const devices = await list(override, `/api/ListDevices?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        let items = devices.map((d) => project(d, fields));
        const a = action as { complianceState?: string; operatingSystem?: string; pageSize?: number };
        if (a.complianceState) items = items.filter((d) => d.complianceState === a.complianceState);
        if (a.operatingSystem) items = items.filter((d) => d.operatingSystem === a.operatingSystem);
        if (a.pageSize) items = items.slice(0, a.pageSize);
        return collection(items);
      }
      case 'm365.intune.device.get': {
        const devices = await list(override, `/api/ListDevices?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const key = (action as { deviceId: string }).deviceId.toLowerCase();
        const d = devices.find((x) => String(x.id ?? x.deviceId ?? '').toLowerCase() === key);
        if (!d) return notFound;
        return resource(project(d, fields));
      }
      case 'm365.org.skus.list': {
        const skus = await list(override, `/api/ListLicenses?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        return collection(skus.map((s) => project(s, fields)));
      }
      case 'm365.user.mailboxes': {
        const mailboxes = await list(override, `/api/ListMailboxes?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const key = (action as { userId: string }).userId.toLowerCase();
        const mb = mailboxes.find((x) => String(x.id ?? '').toLowerCase() === key || String(x.userPrincipalName ?? '').toLowerCase() === key);
        if (!mb) return notFound;
        return resource(project(mb, fields));
      }
      case 'm365.signins.list': {
        const signins = await list(override, `/api/ListSignIns?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const a = action as { userPrincipalName?: string; sinceHours?: number; pageSize?: number };
        let items = signins.map((x) => project(x, fields));
        if (a.userPrincipalName) {
          const upn = a.userPrincipalName.toLowerCase();
          items = items.filter((x) => String(x.userPrincipalName ?? '').toLowerCase() === upn);
        }
        if (a.pageSize) items = items.slice(0, a.pageSize);
        return collection(items);
      }
      case 'm365.sites.list': {
        const sites = await list(override, `/api/ListSites?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        let items = sites.map((s) => project(s, fields));
        const a = action as { search?: string };
        if (a.search) {
          const s = a.search.toLowerCase();
          items = items.filter((x) => String(x.displayName ?? '').toLowerCase().includes(s) || String(x.name ?? '').toLowerCase().includes(s));
        }
        return collection(items);
      }
      case 'm365.site.get': {
        const sites = await list(override, `/api/ListSites?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const key = (action as { siteId: string }).siteId.toLowerCase();
        const site = sites.find((x) => String(x.id ?? '').toLowerCase() === key);
        if (!site) return notFound;
        return resource(project(site, fields));
      }
      case 'm365.group.members.list': {
        const members = await list(override, `/api/ListGroupMembers?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
        const key = (action as { groupId: string }).groupId.toLowerCase();
        let items = members.filter((x) => String(x.groupId ?? '').toLowerCase() === key).map((x) => project(x, fields));
        const a = action as { pageSize?: number };
        if (a.pageSize) items = items.slice(0, a.pageSize);
        return collection(items);
      }
      default:
        return null; // sync walks: native Graph
    }
  } catch {
    return { success: false, errorCode: 'graph_transport_failed' };
  }
}

/** The org's CIPP tenant domains (for the domain-verification alias). */
export async function cippReadTenantDomains(override: CippOverride): Promise<string[]> {
  const tenants = await list(override, `/api/ListTenants?${new URLSearchParams({ tenantFilter: override.cippTenantId })}`);
  const t = tenants.find((x) => tenantIdOf(x) === override.cippTenantId);
  if (!t || !Array.isArray(t.domains)) return [];
  return t.domains.filter((d): d is string => typeof d === 'string').map((d) => d.trim().toLowerCase());
}

/**
 * The legacy-direct AI tool path is the one native Graph route that never goes
 * through readActionService, so it needs its own alias gate. Maps the two
 * aliasable read tools onto their read actions; everything else (sign-ins,
 * group members, mailboxes, and both writes) returns null and the caller falls
 * through to Graph unchanged. The alias layer is read-only by construction, so
 * disable_user / reset_user_password are never aliased.
 */
function directToolToReadAction(
  toolName: string,
  parameters: Record<string, unknown>,
): M365ReadAction | null {
  switch (toolName) {
    case 'get_user': {
      const userId = String(parameters.userId ?? parameters.userPrincipalName ?? '').trim();
      if (!userId) return null;
      return { type: 'm365.user.get', userIdOrUpn: userId };
    }
    case 'list_groups':
      return { type: 'm365.group.list' };
    case 'get_user_signin_activity': {
      const userId = String(parameters.userId ?? '').trim();
      if (!userId) return null;
      return { type: 'm365.signins.list', userPrincipalName: userId };
    }
    case 'get_group_members': {
      const groupId = String(parameters.groupId ?? '').trim();
      if (!groupId) return null;
      return { type: 'm365.group.members.list', groupId };
    }
    case 'get_user_mailboxes': {
      const userId = String(parameters.userId ?? '').trim();
      if (!userId) return null;
      return { type: 'm365.user.mailboxes', userId };
    }
    default:
      return null;
  }
}

/**
 * Serve one legacy-direct AI tool read from CIPP, or null when the toggle is
 * off, the org has no mapped tenant, or the tool is not aliasable. Never
 * throws: a CIPP transport failure maps to the same error codes the direct
 * path would produce for a Graph failure.
 */
export async function cippAliasReadForDirectTool(
  orgId: string,
  toolName: string,
  parameters: Record<string, unknown>,
): Promise<DelegantInvokeResult | null> {
  const action = directToolToReadAction(toolName, parameters);
  if (!action) return null;
  const override = await resolveCippOverride(orgId);
  if (!override) return null;
  const result = await cippAliasRead(override, action);
  if (!result) return null;
  if (!result.success) {
    const notFound = result.errorCode === 'graph_not_found';
    return {
      kind: 'error',
      code: notFound ? 'not_found' : 'tool_error',
      message: notFound
        ? 'Not found in the CIPP backend.'
        : 'The CIPP backend did not answer.',
    };
  }
  return { kind: 'ok', data: result.kind === 'collection' ? result.items : result.resource };
}