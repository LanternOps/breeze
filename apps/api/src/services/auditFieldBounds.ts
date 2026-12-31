/**
 * Column bounds for audit rows. Every audit write passes through
 * `boundAuditLogFields` before its insert (auditService.persistAuditLog, and
 * auditEvents.buildAuditLogParams for services that insert the row inside
 * their own transaction), so a caller-supplied value can never fail the insert
 * or make one row arbitrarily large.
 *
 * Kept free of imports so suites that mock auditService still get the real
 * bounds through auditEvents.
 */

/**
 * Longest value written to each bounded audit_logs column. The varchar widths
 * come from the table (db/schema/audit.ts); the two text columns get a cap so
 * a caller-supplied header or message cannot make one row (or one queued
 * retry) arbitrarily large.
 */
export const AUDIT_FIELD_MAX_LENGTH = {
  actorEmail: 255,
  action: 100,
  resourceType: 50,
  resourceName: 255,
  ipAddress: 45,
  userAgent: 1024,
  errorMessage: 4096,
} as const;

export const AUDIT_TRUNCATION_MARKER = '…[truncated]';

// Postgres refuses U+0000 in text and in jsonb, and refuses an unpaired
// surrogate escape in jsonb. Either would fail the insert on every retry.
const NUL_PATTERN = /\u0000/g;
const LONE_SURROGATE_PATTERN = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REPLACEMENT_CHARACTER = '�';

function storableText(value: string): string {
  return value.replace(NUL_PATTERN, REPLACEMENT_CHARACTER).replace(LONE_SURROGATE_PATTERN, REPLACEMENT_CHARACTER);
}

function boundText(value: string, max: number): string {
  const clean = storableText(value);
  if (clean.length <= max) return clean;
  // varchar(n) counts characters; a JS length (UTF-16 units) is never below
  // the character count, so a cut by JS length always fits. Re-clean in case
  // the cut split a surrogate pair.
  return storableText(clean.slice(0, max - AUDIT_TRUNCATION_MARKER.length)) + AUDIT_TRUNCATION_MARKER;
}

/**
 * `details` in the form it is stored: the jsonb column is written with
 * JSON.stringify, so a value's own serialisation (toJSON on a Date, URL,
 * Buffer or class) decides what lands. Cleaning that form, not the live
 * object, keeps the stored JSON exactly what it was. A value JSON cannot
 * serialise (a cycle, a BigInt) is cleaned as it is and left to the insert.
 */
function storableDetails(details: Record<string, unknown>): unknown {
  let stored: unknown;
  try {
    const text = JSON.stringify(details);
    stored = text === undefined ? details : JSON.parse(text);
  } catch {
    stored = details;
  }
  return storableJson(stored);
}

function storableJson(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return storableText(value);
  if (depth > 32 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => storableJson(entry, depth + 1));
  if (value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[storableText(key)] = storableJson(entry, depth + 1);
  }
  return out;
}

type BoundableAuditFields = {
  actorEmail?: string | null;
  action?: string;
  resourceType?: string;
  resourceName?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  errorMessage?: string | null;
  details?: Record<string, unknown> | null;
};

/**
 * Returns a copy in which no field exceeds its column (a longer value is cut
 * and ends with AUDIT_TRUNCATION_MARKER) and no string carries a character
 * Postgres refuses. Absent fields stay absent. Idempotent.
 */
export function boundAuditLogFields<T extends BoundableAuditFields>(params: T): T {
  const bounded: Record<string, unknown> = { ...params };
  for (const [field, max] of Object.entries(AUDIT_FIELD_MAX_LENGTH)) {
    const value = bounded[field];
    if (typeof value === 'string') bounded[field] = boundText(value, max);
  }
  if (params.details !== undefined && params.details !== null) {
    bounded.details = storableDetails(params.details);
  }
  return bounded as T;
}
