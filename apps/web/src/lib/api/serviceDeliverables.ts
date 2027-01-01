// Typed fetch wrappers for the Service Deliverables API (feature #5573 W01),
// mounted under the org router at /orgs/:orgId/deliverables.
//
// Same idiom as contractDocuments.ts: no generic apiClient, every route
// responds with a `{ data: ... }` envelope, and callers wrap mutations in
// runAction. Unlike contractDocuments.ts the fetcher is a PARAMETER rather
// than an ambient `fetchWithAuth` import: the org record pins every request to
// the org in the URL (`makeOrgFetch`, orgRecordFetch.ts) while the contract
// page uses the ambient `fetchWithAuth`, and both must share one client. The
// org is also part of the path, so `orgIdOverride` is never needed here.

import type {
  AddEvidenceInput,
  CreateDeliverableInput,
  DeliverOccurrenceInput,
  RescheduleOccurrenceInput,
  BulkRescheduleOccurrencesInput,
  UpdateDeliverableInput,
  WaiveOccurrenceInput,
} from '@breeze/shared';

import { extractApiError } from '../apiError';
import { ActionError } from '../runAction';

/** Any `fetchWithAuth`-shaped function — the ambient one or an org-pinned
 *  `OrgFetch`. `orgIdOverride` is optional so an `OrgFetch` (which omits it)
 *  is assignable. */
export type Fetcher = (
  path: string,
  init?: RequestInit & { orgIdOverride?: string },
) => Promise<Response>;

export type DeliverableCadence = 'monthly' | 'quarterly' | 'semiannual' | 'annual' | 'one_time';
export type DeliverableCompletionMode = 'explicit' | 'on_ticket_resolve';
export type DeliverableStatus = 'on_track' | 'due_soon' | 'late' | 'missed' | 'inactive';
export type OccurrenceStatus =
  | 'scheduled'
  | 'open'
  | 'awaiting_evidence'
  | 'delivered'
  | 'missed'
  | 'waived';

/** A `service_deliverables` row plus the derived summary fields the API joins
 *  in (`DeliverableSummary`). Dates are ISO `YYYY-MM-DD`; timestamps ISO 8601. */
export interface Deliverable {
  id: string;
  orgId: string;
  contractId: string | null;
  name: string;
  description: string | null;
  cadence: DeliverableCadence;
  anchorDueDate: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  leadDays: number;
  graceDays: number;
  artifactRequired: boolean;
  completionMode: DeliverableCompletionMode;
  autoEvidenceReportId: string | null;
  ownerUserId: string | null;
  ticketCategoryId: string | null;
  /** #5808 W03 — internal runbook prose for the technician. Never shown to the
   *  customer. */
  instructions: string | null;
  /** #5808 W03 — a live pointer to the checklist template seeded onto each
   *  occurrence's ticket. Editing the template improves every FUTURE
   *  occurrence; already-opened ones keep the rows they were seeded with. */
  checklistTemplateId: string | null;
  portalVisible: boolean;
  active: boolean;
  sortOrder: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  contractName: string | null;
  nextDue: string | null;
  lastDelivered: { at: string; late: boolean; note: string | null } | null;
  openCount: number;
  status: DeliverableStatus;
}

export interface OccurrenceEvidence {
  id: string;
  kind: 'document' | 'report_run' | 'contract_document';
  documentId: string | null;
  reportId: string | null;
  reportRunId: string | null;
  /** #9312: the signed agreement (contract_documents) this evidence cites. */
  contractDocumentId: string | null;
  /** #9961: the cited record's name (document title, report name, or
   *  "<agreement> v<n>"). null when the caller may not read that kind of
   *  record, or it is deleted / not visible — show the short id instead. */
  label: string | null;
  createdAt: string;
}

/** A `service_deliverable_occurrences` row with its evidence (`OccurrenceView`). */
export interface Occurrence {
  id: string;
  orgId: string;
  deliverableId: string;
  nameSnapshot: string;
  periodStart: string;
  periodEnd: string;
  dueAt: string;
  originalDueAt: string;
  status: OccurrenceStatus;
  ticketId: string | null;
  deliveredAt: string | null;
  deliveredByUserId: string | null;
  deliveredVia: 'explicit' | 'ticket' | null;
  deliveryNote: string | null;
  waivedAt: string | null;
  waivedByUserId: string | null;
  waivedReason: string | null;
  createdAt: string;
  updatedAt: string;
  late: boolean;
  evidence: OccurrenceEvidence[];
  /** #5808 W03 — MSP-only checklist progress for this occurrence's ticket.
   *  null when there is no ticket or the ticket has no checklist. The customer
   *  portal has its own DTOs and never carries this. */
  checklist: { done: number; total: number } | null;
}

export interface ListDeliverablesQuery {
  contractId?: string;
  includeInactive?: boolean;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function base(orgId: string): string {
  return `/orgs/${encodeURIComponent(orgId)}/deliverables`;
}

function occurrencePath(orgId: string, occurrenceId: string): string {
  return `${base(orgId)}/occurrences/${encodeURIComponent(occurrenceId)}`;
}

/** The whole `{ data, … }` answer, for a caller that also needs what stands beside `data`. */
async function unwrapEnvelope(res: Response): Promise<{ data: unknown; applied?: unknown } | undefined> {
  if (!res.ok) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    const code =
      body && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string'
        ? (body as { code: string }).code
        : undefined;
    throw new ActionError(extractApiError(body, `Request failed (${res.status})`), res.status, code, body);
  }
  if (res.status === 204) return undefined;
  // A 2xx that is not the `{ data }` envelope (an HTML error page from a proxy,
  // a truncated body, a route that forgot the envelope) must not resolve to
  // `undefined` and read as success downstream.
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new ActionError(`Malformed response body (${res.status})`, res.status);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json) || !('data' in json)) {
    throw new ActionError(`Unexpected response shape (${res.status}): missing data envelope`, res.status, undefined, json);
  }
  return json as { data: unknown; applied?: unknown };
}

/** Unwrap the `{ data }` envelope, or throw an `ActionError` carrying the
 *  API's flat `{ error, code? }` message so `runAction` can toast it. */
export async function unwrapData<T>(res: Response): Promise<T> {
  return (await unwrapEnvelope(res))?.data as T;
}

function jsonInit(method: 'POST' | 'PATCH', body: unknown): RequestInit {
  return { method, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

export async function listDeliverables(
  f: Fetcher,
  orgId: string,
  q: ListDeliverablesQuery = {},
): Promise<Deliverable[]> {
  const params = new URLSearchParams();
  if (q.contractId) params.set('contractId', q.contractId);
  if (q.includeInactive) params.set('includeInactive', 'true');
  const qs = params.toString();
  return unwrapData<Deliverable[]>(await f(`${base(orgId)}${qs ? `?${qs}` : ''}`));
}

export async function createDeliverable(
  f: Fetcher,
  orgId: string,
  body: CreateDeliverableInput,
): Promise<Deliverable> {
  return unwrapData<Deliverable>(await f(base(orgId), jsonInit('POST', body)));
}

export async function updateDeliverable(
  f: Fetcher,
  orgId: string,
  id: string,
  body: UpdateDeliverableInput,
): Promise<Deliverable> {
  return unwrapData<Deliverable>(
    await f(`${base(orgId)}/${encodeURIComponent(id)}`, jsonInit('PATCH', body)),
  );
}

/** #9302 — all-or-nothing bulk move; `contractId: null` makes them standalone. */
export async function moveDeliverables(
  f: Fetcher,
  orgId: string,
  body: { deliverableIds: string[]; contractId: string | null },
): Promise<{ moved: number }> {
  return unwrapData<{ moved: number }>(await f(`${base(orgId)}/move`, jsonInit('POST', body)));
}

/** Soft-delete: the row stays for history, `active` flips to false. */
export async function deactivateDeliverable(f: Fetcher, orgId: string, id: string): Promise<void> {
  await unwrapData<unknown>(await f(`${base(orgId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export async function listOccurrences(
  f: Fetcher,
  orgId: string,
  deliverableId: string,
  limit?: number,
): Promise<Occurrence[]> {
  const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : '';
  return unwrapData<Occurrence[]>(
    await f(`${base(orgId)}/${encodeURIComponent(deliverableId)}/occurrences${qs}`),
  );
}

// The statuses a reschedule is allowed from. Only for an older server: a newer one filters by its own.
const LIVE_OCCURRENCE: ReadonlySet<string> = new Set(['scheduled', 'open', 'awaiting_evidence', 'missed']);

/** The oldest occurrence of a deliverable that can still be moved; undefined when there is none. */
export async function oldestLiveOccurrence(f: Fetcher, orgId: string, deliverableId: string): Promise<Occurrence | undefined> {
  const answer = await unwrapEnvelope(
    await f(`${base(orgId)}/${encodeURIComponent(deliverableId)}/occurrences?state=live&order=asc&limit=1`),
  );
  const applied = answer?.applied as { state?: unknown; order?: unknown } | undefined;
  if (applied?.state === 'live' && applied.order === 'asc') return (answer!.data as Occurrence[])[0];
  // An older server ignores the filter, and this is its newest occurrence of any status. It gives 100 at most.
  return (await listOccurrences(f, orgId, deliverableId, 100))
    .filter((o) => LIVE_OCCURRENCE.has(o.status))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))[0];
}

export async function deliverOccurrence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
  body: DeliverOccurrenceInput,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/deliver`, jsonInit('POST', body)),
  );
}

export async function waiveOccurrence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
  body: WaiveOccurrenceInput,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/waive`, jsonInit('POST', body)),
  );
}

export async function reopenOccurrence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/reopen`, { method: 'POST' }),
  );
}

export async function rescheduleOccurrence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
  body: RescheduleOccurrenceInput,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/reschedule`, jsonInit('POST', body)),
  );
}

export type BulkRescheduleResult =
  | { occurrenceId: string; ok: true; occurrence: Occurrence }
  | { occurrenceId: string; ok: false; status: number; code: string; error: string };

/** #9314 — one request for many occurrences; refused rows come back in `results`. */
export async function bulkRescheduleOccurrences(
  f: Fetcher,
  orgId: string,
  body: BulkRescheduleOccurrencesInput,
): Promise<BulkRescheduleResult[]> {
  const out = await unwrapData<{ results: BulkRescheduleResult[] }>(
    await f(`${base(orgId)}/occurrences/reschedule`, jsonInit('POST', body)),
  );
  return out.results;
}

export async function addEvidence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
  body: AddEvidenceInput,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/evidence`, jsonInit('POST', body)),
  );
}

/**
 * Upload a file as occurrence evidence (#5573 W03). The API files it in the
 * org's document library with category `evidence` and the deliverable's portal
 * flag, then links it. FormData must NOT carry a Content-Type — the browser
 * supplies the multipart boundary.
 */
export async function uploadEvidence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
  form: FormData,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/evidence/upload`, { method: 'POST', body: form }),
  );
}

export async function removeEvidence(
  f: Fetcher,
  orgId: string,
  occurrenceId: string,
  evidenceId: string,
): Promise<Occurrence> {
  return unwrapData<Occurrence>(
    await f(`${occurrencePath(orgId, occurrenceId)}/evidence/${encodeURIComponent(evidenceId)}`, {
      method: 'DELETE',
    }),
  );
}
