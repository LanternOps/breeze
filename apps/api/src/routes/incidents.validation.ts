import { z } from 'zod';
import { envStr } from '../utils/envStr';
import { EDR_PROVIDER_KEYS } from '../services/edrProviders/providerKeys';

export const incidentSeveritySchema = z.enum(['p1', 'p2', 'p3', 'p4']);
export const incidentStatusSchema = z.enum(['detected', 'analyzing', 'contained', 'recovering', 'closed']);
export const incidentEvidenceTypeSchema = z.enum(['file', 'log', 'screenshot', 'memory', 'network']);
export const incidentActorSchema = z.enum(['user', 'brain', 'system']);
export const incidentActionStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
export type IncidentStatus = z.infer<typeof incidentStatusSchema>;
export type IncidentActionStatus = z.infer<typeof incidentActionStatusSchema>;

export const uuidParamSchema = z.object({
  id: z.string().guid(),
});

/** A uuid in canonical lowercase form, so stored ids compare equal to `uuid::text`. */
const canonicalUuid = z.string().guid().transform((id) => id.toLowerCase());

export const createIncidentSchema = z.object({
  orgId: z.string().guid().optional(),
  title: z.string().min(3).max(500),
  classification: z.string().min(2).max(40),
  severity: incidentSeveritySchema,
  summary: z.string().max(10_000).optional(),
  relatedAlerts: z.array(canonicalUuid).max(1000).optional(),
  affectedDevices: z.array(canonicalUuid).max(5000).optional(),
  assignedTo: canonicalUuid.optional(),
  detectedAt: z.string().datetime({ offset: true }).optional(),
  status: z.enum(['detected', 'analyzing']).optional(),
  sourceType: z.enum(['huntress_incident', 's1_threat', 'edr_detection']).optional(),
  sourceRef: z.string().min(1).max(128).optional(),
});

export const listIncidentsSchema = z.object({
  orgId: z.string().guid().optional(),
  status: incidentStatusSchema.optional(),
  severity: incidentSeveritySchema.optional(),
  classification: z.string().max(40).optional(),
  assignedTo: z.string().guid().optional(),
  startDate: z.string().datetime({ offset: true }).optional(),
  endDate: z.string().datetime({ offset: true }).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(250).optional(),
});

export const listIncidentFeedSchema = z.object({
  orgId: z.string().guid().optional(),
  kind: z.enum(['tracked', 'finding']).optional(),
  // Legacy literals plus every EDR-framework provider key (#8166): one feed leg
  // per framework provider row, keyed by `edr_detections.provider`.
  source: z.enum(['breeze', 'huntress', 's1', 'windows_defender', ...EDR_PROVIDER_KEYS]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const containIncidentSchema = z.object({
  actionType: z.string().min(2).max(40),
  description: z.string().min(3).max(10_000),
  executedBy: incidentActorSchema.optional(),
  status: incidentActionStatusSchema.optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  reversible: z.boolean().optional(),
  approvalRef: z.string().max(128).optional(),
  executedAt: z.string().datetime({ offset: true }).optional(),
});

export const addEvidenceSchema = z.object({
  evidenceType: incidentEvidenceTypeSchema,
  description: z.string().max(10_000).optional(),
  collectedAt: z.string().datetime({ offset: true }).optional(),
  collectedBy: incidentActorSchema.optional(),
  hash: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  contentBase64: z.string().max(5_000_000).optional(),
  storagePath: z.string().min(1).max(5000),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/** Postgres holds neither NUL nor half of a surrogate pair in a text or jsonb value. Nobody can see them, so they go. */
const personText = z.string().transform((text) => text.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '').trim());

/** How far the clock of a client may be ahead of the server's. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export const closeIncidentSchema = z.object({
  summary: personText.pipe(z.string().min(3).max(15_000)),
  lessonsLearned: personText.pipe(z.string().max(15_000)).optional(),
  resolvedAt: z.string().datetime({ offset: true })
    .refine((at) => new Date(at).getTime() <= Date.now() + CLOCK_SKEW_MS, 'An incident cannot be resolved in the future')
    .optional(),
});

/** `closed` is a status the route knows, to answer it with the way to close. */
export const changeIncidentStatusSchema = z.object({
  status: z.enum(['analyzing', 'contained', 'recovering', 'closed']),
});

/** Notes of people on one incident. Entries that the system writes are not limited. */
export const MAX_INCIDENT_NOTES = 500;

export const addIncidentNoteSchema = z.object({
  text: personText.pipe(z.string().min(1).max(4_000)),
});

export const ALLOWED_STATUS_TRANSITIONS: Record<IncidentStatus, IncidentStatus[]> = {
  detected: ['analyzing', 'contained'],
  analyzing: ['contained', 'recovering'],
  contained: ['recovering', 'closed'],
  recovering: ['contained', 'closed'],
  closed: [],
};

export const HIGH_RISK_CONTAINMENT_ACTIONS = new Set([
  'network_isolation',
  'account_disable',
  'usb_block',
  'process_kill',
]);

const DEFAULT_EVIDENCE_STORAGE_SCHEMES = 's3,gs,r2,azblob,immutable,https';

/** Exported for tests — pure, so the fallback below needs no module re-import. */
export function parseEvidenceStorageSchemes(raw: string): string[] {
  return raw
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
}

// `envStr` guarantees a non-empty string, but the caller's real invariant is a
// non-empty *parsed* list: a value like `","` or `",,"` survives envStr and
// then parses to zero schemes — an empty allowlist that rejects EVERY evidence
// path. That is the same total-feature-failure outcome as #2823, reached
// through a malformed value instead of an empty one, so fall back to the
// defaults rather than shipping an allowlist that denies everything.
const configuredEvidenceSchemes = parseEvidenceStorageSchemes(
  envStr('EVIDENCE_STORAGE_ALLOWED_SCHEMES', DEFAULT_EVIDENCE_STORAGE_SCHEMES)
);

export const ALLOWED_EVIDENCE_STORAGE_SCHEMES = new Set(
  configuredEvidenceSchemes.length > 0
    ? configuredEvidenceSchemes
    : parseEvidenceStorageSchemes(DEFAULT_EVIDENCE_STORAGE_SCHEMES)
);
export const EVIDENCE_HASH_ALGORITHM = 'sha256';
