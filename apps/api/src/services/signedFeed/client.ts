import { createHash } from 'node:crypto';
import { z } from 'zod';
import { safeFetchFollowingRedirects } from '../urlSafety';
import { parseEd25519PublicKeyList, verifyEd25519 } from './keys';
import { signedFeedDirectoryUrl } from './url';

/**
 * A generic client for a signed, append-only feed of entries (#14129 W5a, spec §10.3 and §10.4).
 * The patch advisory feed is its first user; any later signed feed reuses it with its own
 * namespace, key list and entry schema.
 *
 * Layout (plan contract C8), relative to `baseUrl`:
 *   manifest.json            { schemaVersion: 1, feed, baseSeq, headSeq, generatedAt, pages[] }
 *   manifest.json.ed25519    base64 of a 64-byte Ed25519 signature over manifest.json's exact bytes
 *   <page file>              a JSON array of entries, each with a unique ascending `seq`
 *
 * What a fetch does, in order:
 *   1. GET the manifest and its signature through the SSRF-safe fetch helper (every redirect hop is
 *      re-resolved and checked before it is dialed). Plain GETs: no query string and no header of
 *      this client's own; the helper sends only `Host` and its fixed `User-Agent: Breeze-RMM`, so
 *      nothing identifies the instance. Size and time are capped per request.
 *   2. Verify the signature over the raw manifest bytes BEFORE parsing them.
 *   3. Same manifest hash as the cursor: `up_to_date`. `headSeq` below the cursor: `seq_regression`.
 *   4. Fetch every page that holds a sequence past the cursor. A page's file name is a bare file
 *      name resolved against `baseUrl` (never a URL, a path or `..`), so a page is always fetched
 *      from the feed's own location. Each page must be exactly its declared `size` and match its
 *      `sha256`, and every entry must pass `entrySchema` and sit inside its page's sequence range.
 *   5. The entries past the cursor (or past `baseSeq - 1` when the cursor is older than what the
 *      feed still serves) must run without a gap up to `headSeq`.
 *
 * Any failure returns `rejected` and nothing else: this client writes nothing and applies nothing.
 * The caller applies `entries` and stores `cursor` together, in one transaction.
 */

export const SIGNED_FEED_DEFAULT_MAX_MANIFEST_BYTES = 1024 * 1024;
export const SIGNED_FEED_DEFAULT_MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** Per request: the whole exchange, from DNS to the last byte. */
export const SIGNED_FEED_REQUEST_DEADLINE_MS = 30_000;
/** Most pages one fetch reads. Expired entries leave the feed, so a live feed stays far below this. */
export const SIGNED_FEED_MAX_PAGES = 100;
const SIGNATURE_MAX_BYTES = 1024;

export interface SignedFeedConfig<E> {
  /** The feed's name; the signed manifest must carry the same `feed` value. */
  namespace: string;
  /** https URL of the directory holding `manifest.json`. */
  baseUrl: string;
  /** This feed's own Ed25519 public keys (any one may sign; more than one allows rotation). */
  publicKeys: readonly string[];
  entrySchema: z.ZodType<E & { seq: number }>;
  maxManifestBytes?: number;
  maxPageBytes?: number;
}

export type SignedFeedCursor = { lastSeq: number; lastManifestHash: string | null };

export type SignedFeedRejection =
  | 'bad_config'
  | 'fetch_failed'
  | 'bad_signature'
  | 'schema'
  | 'seq_regression'
  | 'seq_gap'
  | 'hash_mismatch';

export type SignedFeedResult<E> =
  | { status: 'up_to_date' }
  | { status: 'applied'; entries: Array<E & { seq: number }>; cursor: SignedFeedCursor }
  | { status: 'rejected'; reason: SignedFeedRejection; detail: string };

/** A bare file name: no scheme, no slash, no `..`. */
const PAGE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.json$/;

const seqSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const pageSchema = z.object({
  file: z.string().max(128).regex(PAGE_FILE_PATTERN, 'page file must be a bare file name'),
  firstSeq: seqSchema.min(1),
  lastSeq: seqSchema.min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'page sha256 must be 64 lower-case hex characters'),
  size: z.number().int().positive(),
}).refine((p) => p.firstSeq <= p.lastSeq, 'page firstSeq must not exceed lastSeq');

function manifestSchema(namespace: string) {
  return z.object({
    schemaVersion: z.literal(1),
    feed: z.literal(namespace),
    baseSeq: seqSchema.min(1),
    headSeq: seqSchema,
    generatedAt: z.string().datetime({ offset: true }),
    pages: z.array(pageSchema).max(10_000),
  }).refine((m) => m.baseSeq <= m.headSeq + 1, 'baseSeq must not exceed headSeq + 1');
}

class FeedRejection extends Error {
  constructor(public readonly reason: SignedFeedRejection, detail: string) {
    super(detail);
  }
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function zodText(err: z.ZodError): string {
  return err.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

async function fetchBytes(url: string, label: string, maxBytes: number): Promise<Buffer> {
  let response: Response;
  try {
    response = await safeFetchFollowingRedirects(url, {
      method: 'GET',
      maxBytes,
      deadlineMs: SIGNED_FEED_REQUEST_DEADLINE_MS,
    });
  } catch (err) {
    throw new FeedRejection('fetch_failed', `${label}: ${errorText(err)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new FeedRejection('fetch_failed', `${label}: HTTP ${response.status}`);
  }
  try {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(`response body exceeded maxBytes (${maxBytes})`);
    return bytes;
  } catch (err) {
    throw new FeedRejection('fetch_failed', `${label}: ${errorText(err)}`);
  }
}

function parseJson(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    throw new FeedRejection('schema', `${label} is not valid JSON: ${errorText(err)}`);
  }
}

async function fetchOnce<E>(config: SignedFeedConfig<E>, cursor: SignedFeedCursor): Promise<SignedFeedResult<E>> {
  let base: URL;
  let keys: ReturnType<typeof parseEd25519PublicKeyList>;
  try {
    base = signedFeedDirectoryUrl(config.baseUrl);
    keys = parseEd25519PublicKeyList(config.publicKeys, 'feed public key list is invalid');
  } catch (err) {
    throw new FeedRejection('bad_config', errorText(err));
  }
  if (keys.length === 0) throw new FeedRejection('bad_config', 'feed public key list is empty');
  // A feed key must be Ed25519 (an RSA or EC key would parse, then fail every signature).
  const wrongType = keys.findIndex((key) => key.asymmetricKeyType !== 'ed25519');
  if (wrongType !== -1) {
    throw new FeedRejection('bad_config', `feed public key ${wrongType + 1} is not an Ed25519 key`);
  }

  const maxManifestBytes = config.maxManifestBytes ?? SIGNED_FEED_DEFAULT_MAX_MANIFEST_BYTES;
  const maxPageBytes = config.maxPageBytes ?? SIGNED_FEED_DEFAULT_MAX_PAGE_BYTES;

  const manifestUrl = new URL('manifest.json', base).toString();
  const manifestBytes = await fetchBytes(manifestUrl, 'manifest', maxManifestBytes);
  const signatureText = (await fetchBytes(`${manifestUrl}.ed25519`, 'manifest signature', SIGNATURE_MAX_BYTES)).toString('utf8');

  // The signature covers the exact bytes fetched; nothing is parsed before it verifies.
  if (!verifyEd25519(manifestBytes, signatureText, keys)) {
    throw new FeedRejection('bad_signature', 'manifest signature does not verify against any configured feed key');
  }

  const manifestHash = sha256Hex(manifestBytes);
  if (cursor.lastManifestHash !== null && manifestHash === cursor.lastManifestHash) {
    return { status: 'up_to_date' };
  }

  const parsed = manifestSchema(config.namespace).safeParse(parseJson(manifestBytes, 'manifest'));
  if (!parsed.success) throw new FeedRejection('schema', `manifest: ${zodText(parsed.error)}`);
  const manifest = parsed.data;

  if (manifest.headSeq < cursor.lastSeq) {
    throw new FeedRejection(
      'seq_regression',
      `manifest headSeq ${manifest.headSeq} is below the last applied sequence ${cursor.lastSeq}`,
    );
  }

  const after = Math.max(cursor.lastSeq, manifest.baseSeq - 1);
  const needed = manifest.pages
    .filter((p) => p.lastSeq > after)
    .sort((a, b) => a.firstSeq - b.firstSeq);
  if (needed.length > SIGNED_FEED_MAX_PAGES) {
    throw new FeedRejection('schema', `manifest needs ${needed.length} pages; at most ${SIGNED_FEED_MAX_PAGES} are read`);
  }

  const collected: Array<E & { seq: number }> = [];
  for (const page of needed) {
    if (page.size > maxPageBytes) {
      throw new FeedRejection('schema', `page ${page.file} declares ${page.size} bytes; the limit is ${maxPageBytes}`);
    }
    // Capped at the declared size: a longer body is cut off and refused, never buffered.
    const bytes = await fetchBytes(new URL(page.file, base).toString(), `page ${page.file} (declared size ${page.size})`, page.size);
    if (bytes.length !== page.size) {
      throw new FeedRejection('hash_mismatch', `page ${page.file} is ${bytes.length} bytes; the manifest declares size ${page.size}`);
    }
    if (sha256Hex(bytes) !== page.sha256) {
      throw new FeedRejection('hash_mismatch', `page ${page.file} does not match its sha256`);
    }
    const raw = parseJson(bytes, `page ${page.file}`);
    if (!Array.isArray(raw)) throw new FeedRejection('schema', `page ${page.file} is not a JSON array`);
    let previous = 0;
    for (const [index, item] of raw.entries()) {
      const entry = config.entrySchema.safeParse(item);
      if (!entry.success) {
        throw new FeedRejection('schema', `page ${page.file} entry ${index}: ${zodText(entry.error)}`);
      }
      const { seq } = entry.data;
      if (!Number.isSafeInteger(seq) || seq < page.firstSeq || seq > page.lastSeq || seq <= previous) {
        throw new FeedRejection(
          'schema',
          `page ${page.file} entry ${index}: seq ${seq} is out of order or outside ${page.firstSeq}-${page.lastSeq}`,
        );
      }
      previous = seq;
      if (seq > after) collected.push(entry.data);
    }
  }

  collected.sort((a, b) => a.seq - b.seq);
  let expected = after + 1;
  for (const entry of collected) {
    if (entry.seq !== expected) {
      throw new FeedRejection('seq_gap', `expected sequence ${expected}, found ${entry.seq}`);
    }
    expected += 1;
  }
  if (expected - 1 !== manifest.headSeq) {
    throw new FeedRejection('seq_gap', `entries end at ${expected - 1}; the manifest headSeq is ${manifest.headSeq}`);
  }

  return {
    status: 'applied',
    entries: collected,
    cursor: { lastSeq: manifest.headSeq, lastManifestHash: manifestHash },
  };
}

/** One fetch of the feed against `cursor`. Never throws; never writes. */
export async function fetchSignedFeed<E>(
  config: SignedFeedConfig<E>,
  cursor: SignedFeedCursor,
): Promise<SignedFeedResult<E>> {
  try {
    return await fetchOnce(config, cursor);
  } catch (err) {
    if (err instanceof FeedRejection) return { status: 'rejected', reason: err.reason, detail: err.message };
    // Not a classified rejection: most likely a bug. Applied nothing all the same; keep the stack.
    console.error('[signedFeed] unexpected error while fetching a signed feed', err);
    return { status: 'rejected', reason: 'fetch_failed', detail: `unexpected error: ${errorText(err)}` };
  }
}
