/**
 * Test-only signed feed builder (#14137). Every key pair here is generated in memory for one test
 * run: TEST KEYS ONLY, never a feed or release key, and nothing here is committed key material.
 *
 * Builds the files of a feed in the C8 layout (plan contract C8): `manifest.json`, its detached
 * `manifest.json.ed25519` signature (base64 of 64 bytes over the manifest's exact bytes) and
 * content-addressed entry pages.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

export type TestKeyPair = { privateKey: KeyObject; publicKeyBase64: string };

/** A fresh in-memory Ed25519 key pair, public key as base64 of the raw 32 bytes. */
export function generateTestKeyPair(): TestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { privateKey, publicKeyBase64: der.subarray(der.length - 32).toString('base64') };
}

export type TestPage = { file: string; firstSeq: number; lastSeq: number; sha256: string; size: number };

export type TestFeed = {
  manifest: Buffer;
  signature: Buffer;
  pages: Map<string, Buffer>;
  manifestObject: Record<string, unknown> & { pages: TestPage[] };
};

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Sign `manifest` bytes as the publisher does: base64 text of the raw signature. */
export function signManifest(manifest: Buffer, key: TestKeyPair): Buffer {
  return Buffer.from(sign(null, manifest, key.privateKey).toString('base64'));
}

/**
 * A feed whose pages hold `entries` (each must carry `seq`), `pageSize` entries per page.
 * `mutate` edits the manifest object before it is serialized and signed.
 */
export function buildTestFeed(opts: {
  key: TestKeyPair;
  entries: Array<{ seq: number } & Record<string, unknown>>;
  feed?: string;
  baseSeq?: number;
  headSeq?: number;
  pageSize?: number;
  mutate?: (manifest: Record<string, unknown> & { pages: TestPage[] }) => void;
}): TestFeed {
  const pageSize = opts.pageSize ?? 200;
  const sorted = [...opts.entries].sort((a, b) => a.seq - b.seq);
  const pages = new Map<string, Buffer>();
  const pageMeta: TestPage[] = [];
  for (let i = 0; i < sorted.length; i += pageSize) {
    const chunk = sorted.slice(i, i + pageSize);
    const body = Buffer.from(JSON.stringify(chunk));
    const firstSeq = chunk[0]!.seq;
    const file = `entries-${String(firstSeq).padStart(6, '0')}-${sha256(body).slice(0, 8)}.json`;
    pages.set(file, body);
    pageMeta.push({ file, firstSeq, lastSeq: chunk[chunk.length - 1]!.seq, sha256: sha256(body), size: body.length });
  }
  const manifestObject: Record<string, unknown> & { pages: TestPage[] } = {
    schemaVersion: 1,
    feed: opts.feed ?? 'patch-advisories',
    baseSeq: opts.baseSeq ?? (sorted[0]?.seq ?? 1),
    headSeq: opts.headSeq ?? (sorted[sorted.length - 1]?.seq ?? 0),
    generatedAt: '2027-03-01T00:00:00.000Z',
    pages: pageMeta,
  };
  opts.mutate?.(manifestObject);
  const manifest = Buffer.from(JSON.stringify(manifestObject));
  return { manifest, signature: signManifest(manifest, opts.key), pages, manifestObject };
}
