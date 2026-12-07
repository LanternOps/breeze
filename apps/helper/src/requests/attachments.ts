import { getTauriInvoke, requireDevBearerToken, type AgentConfig } from '../lib/helperFetch';
import { useChatStore } from '../stores/chatStore';
import type { PreparedImage } from './imagePrep';
import type { RequestSummary } from './requestsStore';

/*
 * Screenshot bytes for requests (#13240 W06). Uploads and downloads go
 * through `helper_fetch` with base64 bodies, which Rust accepts only on the
 * request attachment routes (src-tauri/src/attachment_fetch.rs).
 *
 * Privacy: no console line here carries a URL, an id or a body.
 */

export const SCREENSHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

/** Why a screenshot did not go. The first five are the upload route's codes. */
export type ShotErrorKind =
  | 'too_large'
  | 'dimensions_too_large'
  | 'unsupported_type'
  | 'rate_limited'
  | 'storage_unavailable'
  | 'reconnecting'
  | 'network'
  | 'failed';

export interface UploadedAttachment {
  id: string;
  filename: string;
  contentType: string;
  byteSize: number;
}

export type UploadOutcome =
  | { ok: true; attachment: UploadedAttachment }
  | { ok: false; error: ShotErrorKind; retryAt: number | null; moved: RequestSummary | null };

const UPLOAD_CODES: readonly ShotErrorKind[] = [
  'too_large',
  'dimensions_too_large',
  'unsupported_type',
  'rate_limited',
  'storage_unavailable',
];
const DOWNLOAD_TIMEOUT_MS = 30_000;
const PRINCIPAL_UNAVAILABLE = 'principal_unavailable';

interface RawAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
  bytes: Blob | null;
}

function config(): AgentConfig | null {
  return useChatStore.getState().agentConfig ?? null;
}

function requestsUrl(cfg: AgentConfig, path: string): string {
  return `${cfg.api_url.replace(/\/$/, '')}/api/v1/helper/requests${path}`;
}

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Uint8Array(
    await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    }),
  );
}

export async function toBase64(blob: Blob): Promise<string> {
  const bytes = await blobBytes(blob);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function blobFromBase64(encoded: string, type: string): Blob {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** The longest wait Assist honours from `Retry-After`. */
export const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

/**
 * `Retry-After` as a time: whole seconds or an HTTP date, kept between now
 * and one hour from now; anything else waits `fallbackSeconds`.
 */
export function parseRetryAfter(value: string | undefined, now: number, fallbackSeconds: number): number {
  const v = value?.trim() ?? '';
  let when = Number.NaN;
  if (/^\d+$/.test(v)) when = now + Math.min(Number(v), MAX_RETRY_AFTER_MS / 1000) * 1000;
  else if (/[a-z]/i.test(v)) when = Date.parse(v);
  if (Number.isNaN(when)) when = now + fallbackSeconds * 1000;
  return Math.min(Math.max(when, now), now + MAX_RETRY_AFTER_MS);
}

const mediaType = (value: string | undefined) => (value ?? '').split(';')[0]!.trim().toLowerCase();
const isScreenshotType = (t: string): t is (typeof SCREENSHOT_TYPES)[number] =>
  (SCREENSHOT_TYPES as readonly string[]).includes(t);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

interface TauriAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
  body_base64?: string | null;
}

async function upload(cfg: AgentConfig, url: string, image: PreparedImage): Promise<RawAnswer> {
  const invoke = await getTauriInvoke();
  if (invoke) {
    const res = (await invoke('helper_fetch', {
      request: {
        url,
        method: 'POST',
        body_base64: await toBase64(image.blob),
        body_content_type: image.contentType,
        stream: false,
      },
    })) as TauriAnswer;
    return { status: res.status, headers: lowerKeys(res.headers), body: res.body, bytes: null };
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${requireDevBearerToken(cfg)}`, 'Content-Type': image.contentType },
    body: image.blob,
  });
  return { status: res.status, headers: headersOf(res), body: await res.text(), bytes: null };
}

async function download(cfg: AgentConfig, url: string): Promise<RawAnswer> {
  const invoke = await getTauriInvoke();
  if (invoke) {
    const res = (await invoke('helper_fetch', {
      request: { url, method: 'GET', response_base64: true, stream: false },
    })) as TauriAnswer;
    const headers = lowerKeys(res.headers);
    const type = mediaType(headers['content-type']);
    const bytes = res.body_base64 && isScreenshotType(type) ? blobFromBase64(res.body_base64, type) : null;
    return { status: res.status, headers, body: res.body, bytes };
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${requireDevBearerToken(cfg)}` } });
  const headers = headersOf(res);
  const type = mediaType(headers['content-type']);
  if (!res.ok || !isScreenshotType(type)) return { status: res.status, headers, body: await res.text(), bytes: null };
  return { status: res.status, headers, body: '', bytes: new Blob([await res.arrayBuffer()], { type }) };
}

function lowerKeys(h: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}

function headersOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => (out[k.toLowerCase()] = v));
  return out;
}

function parse(body: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isAttachment(v: unknown): v is UploadedAttachment {
  const a = v as UploadedAttachment | null;
  return !!a && typeof a === 'object' && typeof a.id === 'string' && typeof a.contentType === 'string';
}

function isSummary(v: unknown): v is RequestSummary {
  const r = v as RequestSummary | null;
  return !!r && typeof r === 'object' && typeof r.id === 'string' && typeof r.subject === 'string';
}

/** Upload one prepared image to a request. Never retried here: each success is a new attachment. */
export async function uploadScreenshot(requestId: string, image: PreparedImage): Promise<UploadOutcome> {
  const cfg = config();
  if (!cfg) return { ok: false, error: 'reconnecting', retryAt: null, moved: null };
  let res: RawAnswer;
  try {
    // No deadline here: Rust gives the upload its own (180 s) and cancels it
    // when it passes, so the answer seen here is always the real outcome.
    res = await upload(cfg, requestsUrl(cfg, `/${encodeURIComponent(requestId)}/attachments`), image);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error: ShotErrorKind = message === PRINCIPAL_UNAVAILABLE ? 'reconnecting' : 'network';
    console.warn(`[assist] requests: screenshot not sent (${error})`);
    return { ok: false, error, retryAt: null, moved: null };
  }
  const body = parse(res.body);
  if (res.status === 201 && isAttachment(body)) return { ok: true, attachment: body };
  const code = body?.code;
  let error: ShotErrorKind = 'failed';
  if (typeof code === 'string' && (UPLOAD_CODES as readonly string[]).includes(code)) error = code as ShotErrorKind;
  else if (res.status === 413) error = 'too_large';
  else if (res.status === 415) error = 'unsupported_type';
  else if (res.status === 429) error = 'rate_limited';
  else if (res.status === 401) error = 'reconnecting';
  const now = Date.now();
  const retryAt =
    error === 'rate_limited'
      ? parseRetryAfter(res.headers['retry-after'], now, 60)
      : error === 'storage_unavailable'
        ? parseRetryAfter(res.headers['retry-after'], now, 30)
        : null;
  const moved = code === 'request_moved' && isSummary(body?.request) ? body.request : null;
  console.warn(`[assist] requests: screenshot refused (${res.status}, ${error})`);
  return { ok: false, error, retryAt, moved };
}

/** One attachment's bytes, typed as one of the three image types; null when not available. */
export async function downloadScreenshot(requestId: string, attachmentId: string): Promise<Blob | null> {
  const cfg = config();
  if (!cfg) return null;
  try {
    const res = await withTimeout(
      download(cfg, requestsUrl(cfg, `/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}`)),
      DOWNLOAD_TIMEOUT_MS,
    );
    if (res.status >= 200 && res.status < 300 && res.bytes) return res.bytes;
    console.warn(`[assist] requests: screenshot not shown (${res.status})`);
    return null;
  } catch {
    console.warn('[assist] requests: screenshot not shown (network)');
    return null;
  }
}

/*
 * Thumbnails share the 120-per-minute view budget with the list and the
 * thread, so each attachment is downloaded once per session. The bytes are
 * kept; each view makes its own `blob:` URL and revokes it when it goes.
 */
let thumbnails = new Map<string, Promise<Blob | null>>();

export function loadThumbnail(requestId: string, attachmentId: string): Promise<Blob | null> {
  const hit = thumbnails.get(attachmentId);
  if (hit) return hit;
  const pending = downloadScreenshot(requestId, attachmentId).then((blob) => {
    // Not kept when it failed, so a later view may try again.
    if (!blob) thumbnails.delete(attachmentId);
    return blob;
  });
  thumbnails.set(attachmentId, pending);
  return pending;
}

export function resetThumbnailsForTests(): void {
  thumbnails = new Map();
}
