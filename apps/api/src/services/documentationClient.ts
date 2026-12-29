import { decryptForColumn, encryptSecret } from './secretCrypto';

/**
 * Weavestream (documentation) browse client.
 *
 * Control from Breeze, store in Weavestream. This module is read-only by
 * design (Phase 2): it never writes to Weavestream. Phase 3 (driver sync)
 * and Phase 4 (reveal/copy audit) build on top of the same connection.
 *
 * Upstream browse contract (see docs/integrations/weavestream-documentation-tab.md):
 *   GET {baseUrl}/api/v1/companies                       -> { companies: [...] }
 *   GET {baseUrl}/api/v1/companies/{companyId}/{section} -> { items: [...] }
 *   Authorization: Bearer <api key>
 * Sections: files, security, backup, passwords, knowledge-base.
 * `passwords` list responses are metadata-only by contract: values are
 * revealed only through a dedicated reveal endpoint (Phase 4), never in a
 * list. `stripSecretFields` is a second, server-side guard in case an
 * upstream list accidentally carries a secret-looking field.
 */

export const DOCUMENTATION_SECTIONS = [
  'files',
  'security',
  'backup',
  'passwords',
  'kbs',
] as const;

export type DocumentationSection = (typeof DOCUMENTATION_SECTIONS)[number];

/** Upstream path segment for each browse section. */
export const SECTION_PATH_SEGMENTS: Record<DocumentationSection, string> = {
  files: 'files',
  security: 'security',
  backup: 'backup',
  passwords: 'passwords',
  kbs: 'knowledge-base',
};

export function isDocumentationSection(value: string): value is DocumentationSection {
  return (DOCUMENTATION_SECTIONS as readonly string[]).includes(value);
}

export function documentationUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

export function encryptDocumentationApiKey(value: string): string | null {
  return encryptSecret(value, { aad: 'documentation_integrations.api_key_encrypted' }) ?? null;
}

export function decryptDocumentationApiKey(encrypted: string): string | null {
  return decryptForColumn(
    'documentation_integrations',
    'api_key_encrypted',
    encrypted,
  );
}

const SECRET_FIELD = /^(value|secret|password|password_value|encrypted_value|plaintext|token|api_key|api-key|recovery_key|private_key|totp|encryption_key)$/i;

export function stripSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretFields);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD.test(key)) continue;
      out[key] = stripSecretFields(field);
    }
    return out;
  }
  return value;
}

/** Accept a bare array or `{ data | items | results | companies }` envelopes. */
export function listFromResponse(body: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(body)) return body as Array<Record<string, unknown>>;
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    for (const key of ['items', 'data', 'results', 'companies']) {
      if (Array.isArray(record[key])) return record[key] as Array<Record<string, unknown>>;
    }
  }
  return [];
}

export async function fetchDocumentationJson(
  baseUrl: string,
  path: string,
  apiKey: string,
): Promise<unknown> {
  const res = await fetch(documentationUrl(baseUrl, path), {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const error = new Error(`Weavestream ${path} -> ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return res.json();
}

export async function fetchDocumentationCompanies(
  baseUrl: string,
  apiKey: string,
): Promise<Array<Record<string, unknown>>> {
  return listFromResponse(await fetchDocumentationJson(baseUrl, '/api/v1/companies', apiKey));
}

export async function fetchDocumentationSection(
  baseUrl: string,
  apiKey: string,
  companyId: string,
  section: DocumentationSection,
): Promise<Array<Record<string, unknown>>> {
  const body = await fetchDocumentationJson(
    baseUrl,
    `/api/v1/companies/${encodeURIComponent(companyId)}/${SECTION_PATH_SEGMENTS[section]}`,
    apiKey,
  );
  return stripSecretFields(listFromResponse(body)) as Array<Record<string, unknown>>;
}
