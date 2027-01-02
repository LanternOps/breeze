import type { ERROR_CODES } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';

/**
 * Fleet software deployments (#13183): one partner-owned package to partner-wide
 * device groups, one deployment per organization, joined by a client-made request
 * id. These routes read the whole partner, so none of them takes the header's
 * organization (`skipOrgIdInjection`).
 */
const BASE = '/software/deployment-requests';
const CROSS_ORG = { skipOrgIdInjection: true } as const;

export type FleetOutcomeKind = 'created' | 'existing' | 'failed' | 'not_created';

export interface FleetOrgOutcome {
  orgId: string;
  orgName: string;
  outcome: FleetOutcomeKind;
  deploymentIds: string[];
  deviceCount: number;
  message?: string;
}

/** The body of a preview, and (plus `requestId`) of a create. Exactly one of `softwareVersionId` / `catalogId`. */
export interface FleetRequestBody {
  name: string;
  softwareVersionId?: string;
  catalogId?: string;
  versionMode?: 'latest' | 'exact';
  requestedVersion?: string;
  deploymentType: 'install';
  partnerGroupIds: string[];
  scheduleType: 'immediate' | 'scheduled';
  scheduledAt?: string;
  options?: Record<string, unknown>;
}

export interface FleetCreateResult {
  requestId: string;
  warnings: string[];
  organizations: FleetOrgOutcome[];
}

/** The 200 body of a create that made no deployment anywhere (`success: false`). */
export interface FleetNotCreatedBody extends FleetCreateResult {
  success: false;
  code: typeof ERROR_CODES.FLEET_DEPLOYMENT_NOT_CREATED;
  error?: string;
}

export interface FleetPreview {
  deviceCount: number;
  warnings: string[];
  organizations: Array<{ orgId: string; orgName: string; deviceCount: number }>;
}

export type FleetRequestStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'completed_with_errors'
  | 'failed'
  | 'cancelled';

export interface FleetRequestRow {
  requestId: string;
  name: string;
  createdAt: string;
  createdBy: string | null;
  organizationCount: number;
  deviceCount: number;
  status: FleetRequestStatus;
}

export interface FleetRequestDeployment {
  id: string;
  name?: string;
  status: FleetRequestStatus;
  deploymentType?: string;
  scheduleType?: string;
  createdAt?: string;
  counts?: { total: number };
  [key: string]: unknown;
}

export interface FleetRequestDetail {
  requestId: string;
  name: string;
  organizations: Array<{ orgId: string; orgName: string; deployments: FleetRequestDeployment[] }>;
}

/** A refused preview or read: the API's code and message, plus what it sent beside them. */
export class FleetRequestError extends Error {
  status: number;
  code?: string;
  warnings: string[];
  count?: number;
  /** True when `message` is the API's own text; false for a developer string built here (a proxy error page, a bad shape). */
  fromServer: boolean;
  constructor(
    message: string,
    status: number,
    extra: { code?: string; warnings?: string[]; count?: number; fromServer?: boolean } = {},
  ) {
    super(message);
    this.name = 'FleetRequestError';
    this.status = status;
    this.code = extra.code;
    this.warnings = extra.warnings ?? [];
    this.count = extra.count;
    this.fromServer = extra.fromServer ?? false;
  }
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await res.json().catch(() => null);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/**
 * Create the request. Returns the raw response for `runAction`, which treats the
 * 200 `{ success: false }` answer as a failure and keeps its body. Reuse the same
 * `requestId` to retry: the server creates only what is missing.
 */
export function createFleetRequest(requestId: string, body: FleetRequestBody): Promise<Response> {
  return fetchWithAuth(BASE, { method: 'POST', body: JSON.stringify({ requestId, ...body }), ...CROSS_ORG });
}

/** What the request would reach, per organization. Writes nothing. Throws `FleetRequestError` on a refusal. */
export async function previewFleetRequest(body: FleetRequestBody): Promise<FleetPreview> {
  const res = await fetchWithAuth(`${BASE}/preview`, { method: 'POST', body: JSON.stringify(body), ...CROSS_ORG });
  const data = await readJson(res);
  if (!res.ok) {
    throw new FleetRequestError(typeof data.error === 'string' ? data.error : `fleet preview: ${res.status}`, res.status, {
      code: typeof data.code === 'string' ? data.code : undefined,
      warnings: stringList(data.warnings),
      count: typeof data.count === 'number' ? data.count : undefined,
      fromServer: typeof data.error === 'string',
    });
  }
  if (!Array.isArray(data.organizations)) throw new FleetRequestError('fleet preview: malformed response', res.status);
  return {
    deviceCount: Number(data.deviceCount ?? 0),
    warnings: stringList(data.warnings),
    organizations: data.organizations as FleetPreview['organizations'],
  };
}

/** One page of fleet requests, newest first. Throws on a failed read. */
export async function listFleetRequests(
  page: number,
  limit: number,
  filters: { status?: string; createdFrom?: string; createdBefore?: string } = {},
): Promise<{ data: FleetRequestRow[]; pagination: { page: number; limit: number; total: number } }> {
  const params = new URLSearchParams({ page: String(page), limit: String(limit), ...filters });
  const res = await fetchWithAuth(`${BASE}?${params}`, CROSS_ORG);
  if (!res.ok) throw new FleetRequestError(`fleet requests: ${res.status}`, res.status);
  const data = await readJson(res);
  // A 200 with no list is a failed read, not "no requests yet".
  if (!Array.isArray(data.data)) throw new FleetRequestError('fleet requests: malformed response', res.status);
  const pagination = (data.pagination ?? {}) as Partial<{ page: number; limit: number; total: number }>;
  return {
    data: data.data as FleetRequestRow[],
    pagination: { page: pagination.page ?? page, limit: pagination.limit ?? limit, total: Number(pagination.total ?? 0) },
  };
}

/** One request's deployments per organization, or null when the caller sees none. Throws on any other failure. */
export async function getFleetRequest(requestId: string): Promise<FleetRequestDetail | null> {
  const res = await fetchWithAuth(`${BASE}/${encodeURIComponent(requestId)}`, CROSS_ORG);
  if (res.status === 404) return null;
  if (!res.ok) throw new FleetRequestError(`fleet request: ${res.status}`, res.status);
  const data = await readJson(res);
  if (!Array.isArray(data.organizations)) throw new FleetRequestError('fleet request: malformed response', res.status);
  return data as unknown as FleetRequestDetail;
}
