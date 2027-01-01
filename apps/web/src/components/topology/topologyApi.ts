import { i18n } from '@/lib/i18n';
import { z } from 'zod';
import { graphNodeSchema, graphRelationshipSchema, graphResponseSchema, relationshipDetailResponseSchema, relationshipEvidenceResponseSchema, topologyViewSchema } from '@breeze/shared/validators/topology';
import { topologyInterfaceHistoryResponseSchema, topologyLinkHealthResponseSchema } from '@breeze/shared/validators/topologyTelemetry';
import type { TopologyInterfaceHistoryQuery } from '@breeze/shared';
import { presenceResponseSchema } from '@breeze/shared/validators/topologyPresence';
import { fetchWithAuth } from '../../stores/auth';
const capability = z.object({ available: z.boolean(), reason: z.string().nullable() });
export const topologySettingsSchema = z.object({
  siteId: z.string().uuid(), settingsRevision: z.string(),
  capabilities: z.object({ ui: capability, diagnostics: capability, physical: capability, collection: capability,
    /** M3 (optional for pre-M3 servers): port measurement and recurring monitoring. Absent = unavailable. */
    interfaceHealth: capability.optional(), recurringMonitoring: capability.optional(),
    /** M4 (optional for pre-M4 servers): flags + provider + org AI policy (M4-D4). Absent = unavailable. */
    ai: capability.optional() }),
  /** Per-site authority (execute/configure + satisfied MFA). The graph projection does not compute these. */
  permissions: z.object({ canEdit: z.boolean(), canDiagnose: z.boolean(), canConfigureMonitoring: z.boolean() }).optional(),
});
export type TopologySettings = z.infer<typeof topologySettingsSchema>;
export class TopologyReadError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
}
/**
 * The organization every topology read is pinned to. A device opened from outside the working org
 * (#9258) lives in its own org; the ambient `?orgId=` would be the working org and the API rejects an
 * org that is not the site's own. Unset = the ambient working org, as before.
 */
let topologyOrgPin: string | null = null;
export function setTopologyOrgPin(orgId: string | null | undefined) { topologyOrgPin = orgId || null; }
/**
 * A topology mutation (or any request that must carry the pinned device org, #9470). Returns the raw
 * `Response` for `runAction` to interpret; the pin is applied exactly as for reads.
 */
export function topologyWrite(path: string, init: Parameters<typeof fetchWithAuth>[1] = {}): Promise<Response> {
  return fetchWithAuth(path, { ...init, ...(topologyOrgPin ? { orgIdOverride: topologyOrgPin } : {}) });
}
/** `body` turns the read into a POST with a JSON body, for reads whose ids would overflow a URL (#8307). Still a read: nothing is mutated. */
export async function topologyRead<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetchWithAuth(path, {
    ...(body === undefined ? { signal } : { signal, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    ...(topologyOrgPin ? { orgIdOverride: topologyOrgPin } : {}),
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    const message = response.status === 403 ? i18n.t('topology:accessDenied')
      : typeof errorBody?.code === 'string' && errorBody.code === 'target_not_configured' ? i18n.t('topology:targetNotConfigured')
      : typeof errorBody?.error === 'string' ? errorBody.error : i18n.t('topology:loadFailed');
    throw new TopologyReadError(message, response.status, typeof errorBody?.code === 'string' ? errorBody.code : undefined);
  }
  return schema.parse(await response.json());
}
export const topologyHealthSchema = z.object({
  siteId: z.string().uuid(), graphRevision: z.string(), healthRevision: z.string(),
  nodes: z.array(z.object({ id: z.string().uuid(), health: graphNodeSchema.shape.health })),
  relationships: z.array(z.object({ id: z.string().uuid(), health: graphRelationshipSchema.shape.health })),
});
export const topologyNodeListSchema = z.object({ siteId: z.string().uuid(), graphRevision: z.string(), total: z.number(), nodes: z.array(graphNodeSchema), cursor: z.string().nullable() });
/**
 * Hidden connections of one view: GET /topology/sites/:siteId/exclusions?view=
 * (M2 D17). Mirrors the API's `ViewExclusionPage` from
 * services/topology/exclusions.ts `listViewExclusions`; the list carries only
 * ACTIVE exclusions, so a revoked row is a contract violation, not a hidden one.
 */
const hiddenConnectionSchema = z.object({
  id: z.string().uuid(), relationshipId: z.string().uuid(), view: topologyViewSchema,
  reason: z.string().min(1).max(500), active: z.literal(true), createdAt: z.string().datetime({ offset: true }),
  createdBy: z.string().uuid().nullable(), revokedAt: z.null(), revokedBy: z.null(),
  relationship: z.object({
    id: z.string().uuid(), kind: z.string(), sourceNodeId: z.string().uuid(), targetNodeId: z.string().uuid(),
    sourceInterfaceId: z.string().uuid().nullable(), targetInterfaceId: z.string().uuid().nullable(),
    evidenceClass: z.string(), lifecycle: z.string(),
  }),
});
export type HiddenConnection = z.infer<typeof hiddenConnectionSchema>;
export const topologyExclusionListSchema = z.object({
  view: topologyViewSchema, graphRevision: z.string().regex(/^(0|[1-9]\d*)$/),
  items: z.array(hiddenConnectionSchema).max(200), nextCursor: z.string().nullable(),
}).transform((body) => ({ view: body.view, graphRevision: body.graphRevision, items: body.items, cursor: body.nextCursor }));
const site = (siteId: string) => `/topology/sites/${encodeURIComponent(siteId)}`;
const siteOwnerSchema = z.object({ id: z.string().uuid(), orgId: z.string().uuid() });
export const topologyApi = {
  relationship: (siteId: string, relationshipId: string, signal?: AbortSignal) =>
    topologyRead(`${site(siteId)}/relationships/${encodeURIComponent(relationshipId)}`, relationshipDetailResponseSchema, signal),
  evidence: (siteId: string, relationshipId: string, cursor?: string, signal?: AbortSignal) =>
    topologyRead(`${site(siteId)}/relationships/${encodeURIComponent(relationshipId)}/evidence?${new URLSearchParams({ limit: '50', ...(cursor ? { cursor } : {}) })}`, relationshipEvidenceResponseSchema, signal),
  exclusions: (siteId: string, view: string, cursor?: string, signal?: AbortSignal) =>
    topologyRead(`${site(siteId)}/exclusions?${new URLSearchParams({ view, limit: '100', ...(cursor ? { cursor } : {}) })}`, topologyExclusionListSchema, signal),
  graph: (siteId: string, query: URLSearchParams, signal?: AbortSignal) => topologyRead(`/topology/sites/${encodeURIComponent(siteId)}/graph?${query}`, graphResponseSchema, signal),
  /** Cross-site presence of this site's assigned devices and its visitors (site location W2). Optional enrichment: callers must not fail the map on an error. */
  presence: (siteId: string, signal?: AbortSignal) => topologyRead(`${site(siteId)}/presence`, presenceResponseSchema, signal),
  settings: (siteId: string, signal?: AbortSignal) => topologyRead(`/topology/sites/${encodeURIComponent(siteId)}/settings`, topologySettingsSchema, signal),
  /** Which organization owns a site (GET /orgs/sites/:id, org-access checked server-side): resolves a deep link to another org's site (#7880). */
  siteOwner: (siteId: string, signal?: AbortSignal) => topologyRead(`/orgs/sites/${encodeURIComponent(siteId)}`, siteOwnerSchema, signal),
  /** Bounded port history (M3 Task 6). A read never polls; the server picks the bucketing. */
  interfaceHistory: (siteId: string, interfaceId: string, query: InterfaceHistoryParams, signal?: AbortSignal) =>
    topologyRead(`${site(siteId)}/interfaces/${encodeURIComponent(interfaceId)}/history?${interfaceHistoryParams(query)}`, topologyInterfaceHistoryResponseSchema, signal),
  /** Current link health with each endpoint port's own measurement (M3 Task 6). */
  linkHealth: (siteId: string, relationshipId: string, signal?: AbortSignal) =>
    topologyRead(`${site(siteId)}/relationships/${encodeURIComponent(relationshipId)}/health`, topologyLinkHealthResponseSchema, signal),
};
export type InterfaceHistoryParams = Pick<TopologyInterfaceHistoryQuery, 'series' | 'from' | 'to'> & Partial<Pick<TopologyInterfaceHistoryQuery, 'resolution' | 'maxBuckets'>>;
export function interfaceHistoryParams(query: InterfaceHistoryParams): URLSearchParams {
  return new URLSearchParams({ series: query.series.join(','), from: query.from, to: query.to,
    ...(query.resolution ? { resolution: query.resolution } : {}), ...(query.maxBuckets ? { maxBuckets: String(query.maxBuckets) } : {}) });
}
