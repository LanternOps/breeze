import { i18n } from '@/lib/i18n';
import { fetchSystemTools, SYSTEM_TOOLS_TIMEOUT_MS, systemToolsTimeoutMs } from '@/lib/systemToolsFetch';

export type FileOpResult = {
  path?: string;
  sourcePath?: string;
  destPath?: string;
  trashId?: string;
  restoredPath?: string;
  status: 'success' | 'failure';
  error?: string;
  unverified?: boolean;
  /** Links that a folder copy left out. */
  skippedLinks?: number;
};

export type TrashItem = {
  originalPath: string;
  trashId: string;
  deletedAt: string;
  deletedBy?: string;
  isDirectory: boolean;
  sizeBytes: number;
};

export type TrashList = {
  items: TrashItem[];
  /** The trash holds more than the device listed. */
  truncated: boolean;
};

export async function listTrash(deviceId: string, failed = 'Failed to list trash'): Promise<TrashList> {
  const response = await fetchSystemTools(`/system-tools/devices/${deviceId}/files/trash`);
  if (!response.ok) {
    const json = await response.json().catch(() => ({ error: failed }));
    throw new Error(json.error || failed);
  }
  const json = await response.json();
  return { items: json.data || [], truncated: json.truncated === true };
}

/**
 * Whether nobody can say if the device made a change: no answer (status 0), an
 * answer that says so, or a server error without a code of ours. The command may
 * have been on its way when something between the page and the API gave up.
 */
export function isUnverifiedWrite(status: number, body: unknown): boolean {
  const answer = typeof body === 'object' && body !== null ? (body as { unverified?: unknown; code?: unknown }) : {};
  return status === 0 || answer.unverified === true
    || (status >= 500 && (typeof answer.code !== 'string' || answer.code === ''));
}

/** The error for a write that was not answered with success. `unknown` is what is said when its outcome is not known. */
async function writeError(response: Response, fallback: string, unknown: string): Promise<Error> {
  const json = await response.json().catch(() => null);
  const told: unknown = json?.error;
  const message = typeof told === 'string' && told ? told : fallback;
  if (!isUnverifiedWrite(response.status, json)) return new Error(message);
  return new UnverifiedOperationError(unknown);
}

/** Sends a write. A request that ends without an answer is an unverified one, but for a cancel. */
async function sendWrite(url: string, init: RequestInit, unknown: string, timeoutMs = SYSTEM_TOOLS_TIMEOUT_MS): Promise<Response> {
  try {
    return await fetchSystemTools(url, init, timeoutMs);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'AbortError') throw error;
    throw new UnverifiedOperationError(unknown);
  }
}

export async function restoreFromTrash(
  deviceId: string,
  trashIds: string[],
  unknown: string,
  failed = 'Restore failed',
): Promise<{ results: FileOpResult[] }> {
  const response = await sendWrite(`/system-tools/devices/${deviceId}/files/trash/restore`, {
    method: 'POST',
    body: JSON.stringify({ trashIds }),
  }, unknown, systemToolsTimeoutMs(30, trashIds.length));
  if (!response.ok) throw await writeError(response, failed, unknown);
  return response.json();
}

export type PurgeAnswer = {
  success: boolean;
  purged?: number;
  /** The device did not say how many it removed. */
  warning?: string;
  /** "<trash id>: <reason>" for items the device could not remove; it names only the first ones. */
  errors?: string[];
};

/** The agent names no more items than this in one answer (`maxTrashPurgeErrors` in `agent/internal/remote/tools/fileops.go`). */
export const PURGE_NAMES_MAX = 32;

/**
 * What a purge left behind: each item by the path it was deleted from, and how many the device did not name.
 * `remaining` is how many items the trash still holds, read after everything was to go.
 * `atLeast`: the device named as many as it can, so there may be more than `count`.
 */
export function purgeLeftovers(
  answer: PurgeAnswer,
  asked: string[] | 'all',
  items: TrashItem[],
  remaining: number | null,
): { count: number; atLeast: boolean; named: string[]; unnamed: number; ids: string[]; paths: string[] } {
  // An id can hold ": " itself, so the longest one that fits is meant.
  const byLength = [...items].sort((a, b) => b.trashId.length - a.trashId.length);
  const entries = (answer.errors ?? []).map((entry) => {
    const item = byLength.find(({ trashId }) => entry.startsWith(`${trashId}: `));
    return item
      ? { id: item.trashId, path: item.originalPath, text: `${item.originalPath}${entry.slice(item.trashId.length)}` }
      : { id: entry.split(': ')[0]!, path: entry.split(': ')[0]!, text: entry };
  });
  const named = entries.map(({ text }) => text);
  // Something put into the trash meanwhile is no leftover: the list counts only when the device named one.
  const missing = asked === 'all'
    ? (named.length > 0 ? remaining ?? 0 : 0)
    : asked.length - (answer.purged ?? asked.length);
  const count = Math.max(named.length, missing);
  return {
    count,
    atLeast: named.length >= PURGE_NAMES_MAX,
    named,
    unnamed: count - named.length,
    ids: entries.map(({ id }) => id),
    paths: entries.map(({ path }) => path),
  };
}

export async function purgeTrash(
  deviceId: string,
  trashIds: string[] | 'all',
  unknown: string,
  failed = 'Purge failed',
): Promise<PurgeAnswer> {
  const response = await sendWrite(`/system-tools/devices/${deviceId}/files/trash/purge`, {
    method: 'POST',
    body: JSON.stringify(trashIds === 'all' ? { purgeAll: true } : { trashIds }),
  }, unknown);
  if (!response.ok) throw await writeError(response, failed, unknown);
  return response.json();
}

// Signals that a single-item mutating operation timed out and may or may not
// have completed on the device. Callers should render a "verify before
// retrying" state rather than a hard failure.
export class UnverifiedOperationError extends Error {
  readonly unverified = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'UnverifiedOperationError';
  }
}

export async function uploadFile(
  deviceId: string,
  body: { path: string; content: string; encoding?: string },
  opts?: { signal?: AbortSignal; unknown?: string },
): Promise<{ path: string; size?: number }> {
  const unknown = opts?.unknown ?? 'Upload unverified';
  const response = await sendWrite(`/system-tools/devices/${deviceId}/files/upload`, {
    method: 'POST',
    body: JSON.stringify(body),
    signal: opts?.signal,
  }, unknown);
  if (!response.ok) throw await writeError(response, i18n.t('remote:fileManager.errors.upload'), unknown);
  const json = await response.json();
  return json.data ?? { path: body.path };
}

export type BulkOutcome = {
  result: 'success' | 'failure' | 'unverified';
  failed: number;
  unverified: number;
};

export function summarizeBulkResults(results: FileOpResult[]): BulkOutcome {
  const failed = results.filter((r) => r.status === 'failure' && !r.unverified).length;
  const unverified = results.filter((r) => r.unverified).length;
  return { result: failed > 0 ? 'failure' : unverified > 0 ? 'unverified' : 'success', failed, unverified };
}

/** "name: reason" for each item that failed or whose outcome is not known; the reason alone when nothing names the item. */
export function bulkReasons(
  results: FileOpResult[],
  nameOf: (result: FileOpResult, index: number) => string,
  fallback: string,
): string[] {
  return results.flatMap((r, index) => {
    if (r.status !== 'failure' && !r.unverified) return [];
    const name = nameOf(r, index);
    return [`${name ? `${name}: ` : ''}${r.error ?? fallback}`];
  });
}
