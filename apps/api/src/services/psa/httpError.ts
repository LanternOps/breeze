/**
 * What an adapter may say about an answer it did not expect.
 *
 * The status code is always reported. The text is shown only when it reads as
 * an error message, because a technician needs the PSA's own explanation to
 * tell a wrong key from a wrong address. The credentials of the connection are
 * masked in it, and it is cut to `PSA_ADAPTER_ERROR_BODY_MAX` characters.
 */
import { summarizeResponseBody } from '../httpFailureMessage';
import { PSA_ADAPTER_ERROR_BODY_MAX } from './types';

const MASK = '********';

/** An error answer is small; a larger one is a document. */
const MAX_ERROR_BODY_LENGTH = 64 * 1024;

/**
 * Shorter values are not removed: one or two characters occur in every
 * sentence, and masking them would destroy the message.
 */
const MIN_SECRET_LENGTH = 3;

/** Credential fields that are configuration, not credentials. */
const NON_CREDENTIAL_KEYS = new Set(['baseUrl', 'type']);

export interface PsaRequestSecrets {
  /** The connection's credentials, as the adapter holds them. */
  credentials: object;
  /** The headers that authenticate the request, as sent. */
  authHeaders: Record<string, string>;
}

function decodeUriPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The other parts of a base URL; they are masked like the credentials. */
function baseUrlSecrets(baseUrl: unknown): string[] {
  if (typeof baseUrl !== 'string') return [];
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return [];
  }
  return [url.username, url.password, ...url.searchParams.values(), url.hash.slice(1)]
    .flatMap((part) => [part, decodeUriPart(part)]);
}

/**
 * The forms in which a credential of this request can come back. Letter case is
 * ignored when they are masked, and JSON escapes are decoded (`maskCredentials`).
 */
function secretForms({ credentials, authHeaders }: PsaRequestSecrets): string[] {
  const values = [
    ...Object.entries(credentials)
      .filter(([key, value]) => !NON_CREDENTIAL_KEYS.has(key) && typeof value === 'string')
      .map(([, value]) => value as string),
    // The header value, and what follows the scheme (`Basic <token>`), also in
    // the base64url alphabet and without padding.
    ...Object.values(authHeaders).flatMap((value) => {
      const token = value.slice(value.indexOf(' ') + 1).replace(/=+$/, '');
      return [value, token, token.replaceAll('+', '-').replaceAll('/', '_')];
    }),
    ...baseUrlSecrets((credentials as { baseUrl?: unknown }).baseUrl),
  ];
  const forms = values.flatMap((value) => [
    value,
    encodeURIComponent(value),
    // Without padding, so that the padded form is found as well.
    Buffer.from(value).toString('base64').replace(/=+$/, ''),
    Buffer.from(value).toString('base64url'),
  ]);
  return [...new Set(forms)]
    .filter((form) => form.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
}

function maskCredentials(text: string, forms: readonly string[]): string {
  if (forms.length === 0) return text;
  const pattern = new RegExp(forms.map((form) => form.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('|'), 'gi');
  return text.replace(pattern, MASK);
}

const MAX_ESCAPE_LEVELS = 5;

/** Decode JSON-style escapes, also ones that were escaped again; `''` when they are nested deeper than any message. */
function decodeJsonEscapes(text: string): string {
  let current = text;
  for (let level = 0; level <= MAX_ESCAPE_LEVELS; level += 1) {
    const next = current.replace(/\\(?:u([0-9a-f]{4})|(["\\/]))/gi, (_match, hex?: string, char?: string) =>
      hex ? String.fromCharCode(Number.parseInt(hex, 16)) : char!);
    if (next === current) return current;
    current = next;
  }
  return '';
}

/** Fields that hold the text of an error in the PSAs' and gateways' JSON answers. */
const ERROR_TEXT_KEYS = [
  'message', 'messages', 'errormessage', 'errormessages', 'error', 'errors', 'errordescription',
  'description', 'detail', 'details', 'title', 'reason', 'fault', 'faultstring',
];
/** The ones that say nothing about WHAT is wrong; other names go in front of their text. */
const PLAIN_TEXT_KEYS = new Set([
  'message', 'messages', 'errormessage', 'errormessages', 'error', 'errors', 'errordescription',
]);
const MAX_ERROR_NESTING = 3;

const normalizeKey = (key: string) => key.toLowerCase().replace(/[_-]/g, '');

/** Errors keyed by field name: `{"project": "…"}` or `{"subject": [{"description": "…"}]}`. */
function collectFieldErrors(value: object, depth: number): string[] {
  return Object.entries(value).flatMap(([field, entry]) => {
    const texts = (Array.isArray(entry) ? entry : [entry]).flatMap((item: unknown) =>
      typeof item === 'string' ? [item] : collectErrorText(item, depth + 1));
    return PLAIN_TEXT_KEYS.has(normalizeKey(field)) ? texts : texts.map((text) => `${field}: ${text}`);
  });
}

function collectErrorText(value: unknown, depth = 0): string[] {
  if (depth > MAX_ERROR_NESTING || value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((entry) => collectErrorText(entry, depth + 1));

  const fields = new Map<string, unknown>(Object.entries(value).map(([key, entry]) => [normalizeKey(key), entry]));
  const texts = ERROR_TEXT_KEYS.flatMap((key) => {
    const entry = fields.get(key);
    if (typeof entry === 'string') return [entry];
    if (Array.isArray(entry)) {
      return entry.flatMap((item: unknown) => (typeof item === 'string' ? [item] : collectErrorText(item, depth + 1)));
    }
    if (entry === null || typeof entry !== 'object' || key === 'details') return [];
    // Jira: {"errors": {"project": "…"}}.
    return key === 'errors' ? collectFieldErrors(entry, depth) : collectErrorText(entry, depth + 1);
  });
  // Zendesk: {"error": "…", "details": {"subject": [{"description": "…"}]}}. Read
  // only beside an error text: alone, the key does not make this an error.
  const details = fields.get('details');
  if (texts.length > 0 && details !== null && typeof details === 'object' && !Array.isArray(details)) {
    texts.push(...collectFieldErrors(details, depth));
  }
  // Freshservice: {"field": "priority", "message": "It should be a Number"}.
  const field = fields.get('field');
  return typeof field === 'string' && field ? texts.map((text) => `${field}: ${text}`) : texts;
}

/** One short line of words: not a document, a setting, a list or a token. */
function plainErrorText(body: string): string {
  const text = body.trim();
  if (text.length > PSA_ADAPTER_ERROR_BODY_MAX || /[\r\n<>{}=]/.test(text)) return '';
  if (!/\p{L}{2}/u.test(text) || text.split(/\s+/).some((word) => word.length > 40)) return '';
  return text;
}

function errorText(contentType: string | null, body: string): string {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const isJson = type === 'application/json' || type === 'text/json' || type.endsWith('+json');
  if (!isJson && type !== 'text/plain') return '';
  if (body.length > MAX_ERROR_BODY_LENGTH) return '';

  // Some servers label their JSON as plain text.
  if (isJson || /^\s*[{[]/.test(body)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return '';
    }
    return typeof parsed === 'string' ? plainErrorText(parsed) : [...new Set(collectErrorText(parsed))].join('; ');
  }
  return plainErrorText(body);
}

/**
 * The PSA's own explanation in a non-2xx answer, safe to show; `''` when the
 * answer does not read as an error message.
 */
export async function psaErrorDetail(response: Response, secrets: PsaRequestSecrets): Promise<string> {
  const body = await response.text().catch(() => '');
  const text = errorText(response.headers.get('content-type'), body);
  if (!text) return '';

  const forms = secretForms(secrets);
  // Masked before the text is changed, because removing markup can take a piece
  // out of a secret, and again after each decoding, because that can put a secret
  // together. Cut last, so that no part of a secret is left at the end.
  let detail = maskCredentials(text, forms);
  detail = maskCredentials(summarizeResponseBody(detail, MAX_ERROR_BODY_LENGTH), forms);
  detail = maskCredentials(decodeJsonEscapes(detail), forms).replace(/\s+/g, ' ').trim();
  detail = detail.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${MASK}`);
  return detail.length > PSA_ADAPTER_ERROR_BODY_MAX
    ? `${detail.slice(0, PSA_ADAPTER_ERROR_BODY_MAX - 1).trimEnd()}…`
    : detail;
}

/** The error an adapter throws for a non-2xx answer. */
export async function psaApiError(vendor: string, response: Response, secrets: PsaRequestSecrets): Promise<Error> {
  const detail = await psaErrorDetail(response, secrets);
  return new Error(`${vendor} API error (${response.status})${detail ? `: ${detail}` : ''}`);
}

/** For a 2xx answer that did not come from the product: most often a wrong address. */
export function psaUnreadableAnswerError(vendor: string, status: number): Error {
  return new Error(
    `${vendor} returned an unreadable answer (${status}). Check that the base URL is the address of the ${vendor} API.`
  );
}

/**
 * The JSON of a 2xx answer. A body that is not JSON gives a fixed text.
 */
export async function readPsaJson<T>(vendor: string, response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw psaUnreadableAnswerError(vendor, response.status);
  }
}
