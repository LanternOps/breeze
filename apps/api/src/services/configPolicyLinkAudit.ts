import { sanitizeAuditPayload } from './auditPayloadSanitizer';
import { hmacFingerprint } from './secretCrypto';

/**
 * Values recorded only as a digest: command text, script parameters and
 * request details can carry credentials under any name, and the digest still
 * shows whether the value changed. The digest is keyed (the server's secret
 * fingerprint key, under this module's own domain), so a reader of the audit
 * log cannot test a guessed value against it.
 */
const DIGEST_ONLY_KEYS = new Set(['command', 'parameters', 'headers', 'expectedBody', 'scriptContent']);
/** Masked outright: any key whose name suggests a credential, wherever it sits. */
const CREDENTIAL_NAME = /pass(word|phrase)?|secret|token|api[_-]?key|credential|private[_-]?key|auth(orization)?$/i;
const MAX_DEPTH = 12;

const DIGEST_DOMAIN = 'config-policy-link-audit\0';

function digest(value: unknown): { redacted: true; fingerprint: string } {
  return { redacted: true, fingerprint: hmacFingerprint(`${DIGEST_DOMAIN}${JSON.stringify(value ?? null)}`) };
}

/**
 * Feature-link settings as an audit row may hold them: code and request values
 * as keyed digests, credential-like names masked. Used by the update audit
 * below and by the generic assistant/MCP tool row (aiToolAuditInput.ts).
 */
export function withoutSensitiveValues(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[REDACTED]';
  if (Array.isArray(value)) return value.map((entry) => withoutSensitiveValues(entry, depth + 1));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (DIGEST_ONLY_KEYS.has(key)) out[key] = digest(entry);
    else if (CREDENTIAL_NAME.test(key)) out[key] = '[REDACTED]';
    else out[key] = withoutSensitiveValues(entry, depth + 1);
  }
  return out;
}

function pick(source: Record<string, unknown> | null | undefined, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = withoutSensitiveValues(source?.[key] ?? null);
  return out;
}

/**
 * Audit details for a feature-link update: which link and feature type, which
 * fields changed, and their values before and after. Code and request values
 * are recorded as digests, credential-like names are masked, and the shared
 * audit sanitizer runs here and again when the event is written.
 */
export function featureLinkUpdateAuditDetails(
  linkId: string,
  existing: { featureType: string } & Record<string, unknown>,
  updated: Record<string, unknown> | null | undefined,
  changes: Record<string, unknown>,
): Record<string, unknown> {
  const changedFields = Object.keys(changes);
  return sanitizeAuditPayload({
    linkId,
    featureType: existing.featureType,
    changedFields,
    before: pick(existing, changedFields),
    after: pick(updated ?? changes, changedFields),
  }) as Record<string, unknown>;
}
