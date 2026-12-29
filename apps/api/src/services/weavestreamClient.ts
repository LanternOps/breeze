import { decryptForColumn, encryptSecret } from './secretCrypto';

export const DEFAULT_WEAVESTREAM_BASE_URL = 'https://docs.dove.services';

export function weavestreamUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

export function normalizeWeavestreamBaseUrl(value: string): string {
  return value.replace(/\/$/, '');
}

export type WeavestreamCompany = {
  id: string;
  name: string | null;
  slug?: string | null;
  [key: string]: unknown;
};

export type WeavestreamArticle = {
  id: string;
  slug?: string | null;
  title?: string | null;
  folderId?: string | null;
  [key: string]: unknown;
};

export function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
}

export function unwrapCompanies(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload as Array<Record<string, unknown>>;
  if (payload && typeof payload === 'object' && 'companies' in payload) {
    const companies = (payload as { companies: unknown }).companies;
    return Array.isArray(companies) ? (companies as Array<Record<string, unknown>>) : [];
  }
  return [];
}

export function unwrapArticles(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload as Array<Record<string, unknown>>;
  if (payload && typeof payload === 'object' && 'articles' in payload) {
    const articles = (payload as { articles: unknown }).articles;
    return Array.isArray(articles) ? (articles as Array<Record<string, unknown>>) : [];
  }
  return [];
}

export async function weavestreamFetchJson(
  baseUrl: string,
  path: string,
  apiKey: string,
  signal?: AbortSignal,
  method: string = 'GET',
): Promise<unknown> {
  const res = await fetch(weavestreamUrl(baseUrl, path), {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Weavestream ${path} -> ${res.status}`);
  }
  return res.json();
}

export function encryptWeavestreamApiKey(value: string): string | null {
  return encryptSecret(value, { aad: 'weavestream_integrations.api_key_encrypted' }) ?? null;
}

export function slugifyCompanyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug.length >= 3 ? slug : 'client';
}

export function decryptWeavestreamApiKey(apiKeyEncrypted: string | null | undefined): string | null {
  if (!apiKeyEncrypted) return null;
  return decryptForColumn('weavestream_integrations', 'api_key_encrypted', apiKeyEncrypted);
}

export async function testWeavestreamConnection(
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; companies: Array<Record<string, unknown>> }> {
  const payload = await weavestreamFetchJson(baseUrl, '/api/v1/companies', apiKey, signal);
  return { ok: true, companies: unwrapCompanies(payload) };
}

export async function createWeavestreamCompany(
  baseUrl: string,
  apiKey: string,
  input: { name: string; slug?: string; type?: string; notes?: string },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    name: input.name,
    slug: input.slug ?? slugifyCompanyName(input.name),
    type: input.type ?? 'CLIENT',
  };
  if (input.notes) body.notes = input.notes;
  const res = await fetch(weavestreamUrl(baseUrl, '/api/v1/companies'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Weavestream POST /api/v1/companies -> ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function listWeavestreamCompanies(
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  const payload = await weavestreamFetchJson(baseUrl, '/api/v1/companies', apiKey, signal);
  return unwrapCompanies(payload);
}

export async function listWeavestreamArticles(
  baseUrl: string,
  apiKey: string,
  companyId: string,
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  const payload = await weavestreamFetchJson(baseUrl, `/api/v1/companies/${encodeURIComponent(companyId)}/articles`, apiKey, signal);
  return unwrapArticles(payload);
}
