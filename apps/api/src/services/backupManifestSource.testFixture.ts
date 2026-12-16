import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

// Shared test-only writer. Never assemble the multi-GiB acceptance document.
export function v4Fixture(id: string, logical: Buffer | Iterable<Buffer>, entries: number, cut = 32 << 20) {
  const hash = createHash('sha256');
  const segments = new Map<string, Buffer>();
  const parts: { ordinal: number; bytes: number; decodedBytes: number; sha256: string }[] = [];
  let decodedBytes = 0;
  let chunks: Buffer[] = [];
  let length = 0;
  function flush() {
    const stored = gzipSync(Buffer.concat(chunks, length));
    const ordinal = parts.length;
    const sha256 = createHash('sha256').update(stored).digest('hex');
    segments.set(`snapshots/${id}/manifest-parts/${String(ordinal).padStart(6, '0')}-${sha256}.bin`, stored);
    parts.push({ ordinal, bytes: stored.length, decodedBytes: length, sha256 });
    chunks = [];
    length = 0;
  }
  for (const chunk of Buffer.isBuffer(logical) ? [logical] : logical) {
    hash.update(chunk);
    decodedBytes += chunk.length;
    for (let offset = 0; offset < chunk.length;) {
      const piece = chunk.subarray(offset, offset + cut - length);
      chunks.push(piece);
      length += piece.length;
      offset += piece.length;
      if (length === cut) flush();
    }
  }
  if (length) flush();
  const files = { encoding: 'gzip-snapshot-json-v1', entries, decodedBytes, decodedSha256: hash.digest('hex'), parts };
  const root = Buffer.from(JSON.stringify({ id, formatVersion: 4, files }) + '\n');
  return { root, segments, files };
}
