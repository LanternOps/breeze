import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { expect, it, vi } from 'vitest';
import { manifestReadOptions, openManifestSource, type ManifestLimits } from './backupManifestSource';
import { scanManifest } from './backupManifestScanner';
import { v4Fixture } from './backupManifestSource.testFixture';

const vectors: {
  name: string; rootBase64: string; logicalBase64: string; limits?: ManifestLimits;
  parts: { key: string; storedBase64: string }[];
  expect: { ok: boolean; entries?: number; decodedSha256?: string; kind?: string };
}[] = JSON.parse(readFileSync(new URL('../../../../agent/internal/backup/testdata/manifest-v4-vectors.json', import.meta.url), 'utf8'));

function reader(root: Buffer, segments = new Map<string, Buffer>(), id = 's1') {
  return { open: vi.fn(async (key: string, _maxBytes: number) => {
    const data = key === `snapshots/${id}/manifest.json` ? root : segments.get(key);
    if (!data) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return Readable.from([data.subarray(0, 7), data.subarray(7)]);
  }) };
}
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

it('defaults the decoded work budget to the format ceiling and accepts a lower override', () => {
  try {
    vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', '');
    const { limits, budget } = manifestReadOptions();
    expect(budget.maxBytes).toBe(limits.totalDecodedBytes);
    vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', '1024');
    expect(manifestReadOptions().budget.maxBytes).toBe(1024);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(vectors)('$name', async vector => {
  const id = vector.parts[0]?.key.split('/')[1] ?? 's1';
  const root = Buffer.from(vector.rootBase64, 'base64');
  const read = reader(root, new Map(vector.parts.map(p => [p.key, Buffer.from(p.storedBase64, 'base64')])), id);
  async function run() {
    const source = await openManifestSource(read, id, { limits: vector.limits });
    const data = await buffer(source.stream);
    expect(source.root).toEqual({ size: root.length, sha256: hash(root) });
    expect(data).toEqual(Buffer.from(vector.logicalBase64, 'base64'));
    const { entries } = await scanManifest(Readable.from([data]), { onEntry() {} });
    source.verifyEntries(entries);
    return { ok: true, entries, decodedSha256: hash(data) };
  }
  if (vector.expect.ok) await expect(run()).resolves.toEqual(vector.expect);
  else await expect(run()).rejects.toMatchObject({ kind: vector.expect.kind });
  if (vector.expect.kind === 'over_limit') expect(read.open).toHaveBeenCalledOnce();
});

it('replays a 3 MiB single byte for byte without reopening', async () => {
  const data = Buffer.alloc(3 << 20, 0xa5);
  const read = reader(data);
  const source = await openManifestSource(read, 's1');
  expect(source.format).toBe('single');
  expect((await buffer(source.stream)).equals(data)).toBe(true);
  expect(source.root).toEqual({ size: data.length, sha256: hash(data) });
  expect(read.open).toHaveBeenCalledOnce();
});

it.each([0, 1])('classifies up to 1 MiB (+%i)', async extra => {
  const { root, segments } = v4Fixture('s1', Buffer.from('{"files":null}'), 0);
  const padded = Buffer.from(root.toString().padEnd((1 << 20) + extra));
  const source = await openManifestSource(reader(padded, segments), 's1');
  expect(source.format).toBe(extra ? 'single' : 'v4');
  await buffer(source.stream);
});

it('binds the root before fetching a segment and hashes each part before yielding', async () => {
  const { root, segments } = v4Fixture('s1', Buffer.from('{"files":[]}'), 0);
  const read = reader(root, segments);
  await expect(openManifestSource(read, 's1', { expected: { size: root.length, sha256: '0'.repeat(64) } }))
    .rejects.toMatchObject({ mismatch: 'digest' });
  expect(read.open).toHaveBeenCalledOnce();
  for (const data of segments.values()) data.fill(0);
  const source = await openManifestSource(read, 's1');
  await expect(source.stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ kind: 'segment_digest_mismatch' });
});

it.each(['{}', '{"files":null,"FileS":[]}', '{"files":[]}{}', '{"files":[]', '{"files":[1]}',
  '{"files":[' + '['.repeat(33) + ']'.repeat(33) + ']}', '{"files":["' + 'a'.repeat(1 << 20) + '"]}',
  '{"files":[],"meta":"' + 'a'.repeat(8 << 20) + '"}'])('rejects invalid logical document %# before EOF', async logical => {
  const { root, segments } = v4Fixture('s1', Buffer.from(logical), logical.startsWith('{"files":[[') || logical.startsWith('{"files":["') ? 1 : 0);
  const source = await openManifestSource(reader(root, segments), 's1');
  await expect(buffer(source.stream).then(data => data.length)).rejects.toMatchObject({ kind: 'logical_mismatch' });
});

it.each([
  ['"entries":0', '"entr\\u0069es":0,"entries":0'],
  ['"ordinal":0', '"ordinal":0,"ordinal":0'],
  ['"formatVersion":4', '"formatVersion":4e0'],
  ['"entries":0', '"entries":0.0'],
  ['"id":"s1"', '"id":".."'],
  ['"ordinal":0', '"ordinal":null'],
  ['"ordinal":0', '"unknown":0,"ordinal":0'],
])('rejects a malformed root before fetching parts %#', async (field, replacement) => {
  const { root } = v4Fixture('s1', Buffer.from('{"files":[]}'), 0);
  const read = reader(Buffer.from(root.toString().replace(field, replacement)));
  await expect(openManifestSource(read, 's1')).rejects.toMatchObject({ kind: 'root_invalid' });
  expect(read.open).toHaveBeenCalledOnce();
});

it.each([0, 2, 3, 7, -8, -1, 8, 9])('validates gzip byte %i after stored digest verification', async index => {
  const logical = Buffer.from('{"files":null}');
  const { root, segments } = v4Fixture('s1', logical, 0);
  const [key, data] = [...segments][0]!;
  const previous = hash(data);
  data[index < 0 ? data.length + index : index] = 255 - data.at(index)!;
  const next = hash(data);
  const read = reader(Buffer.from(root.toString().replace(previous, next)), new Map([[key.replace(previous, next), data]]));
  const source = await openManifestSource(read, 's1');
  if (index === 8 || index === 9) expect(await buffer(source.stream)).toEqual(logical);
  else await expect(buffer(source.stream)).rejects.toMatchObject({ kind: 'segment_decode' });
});

it.each(['not_found', 'transport'])('reports %s while opening', async kind => {
  const read = reader(Buffer.alloc(0));
  read.open.mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: kind === 'not_found' ? 'ENOENT' : 'EIO' }));
  await expect(openManifestSource(read, 's1')).rejects.toMatchObject({ kind });
});

it('shares the input window across the files key and empty array', async () => {
  const pad = ' '.repeat(5 << 20);
  const { root, segments } = v4Fixture('s1', Buffer.from(`{"files":${pad}[${pad}]}`), 0);
  const source = await openManifestSource(reader(root, segments), 's1');
  await expect(buffer(source.stream).then(data => data.length)).rejects.toMatchObject({ kind: 'logical_mismatch' });
});

it('reads a production cut inside a UTF-8 character and refuses a missing final part', async () => {
  const prefix = '{"files":[{}],"metadata":[';
  const value = '"' + 'x'.repeat(7 << 20) + '",';
  const head = Buffer.from(prefix + value.repeat(4) + '"');
  const fixture = v4Fixture('s1', [head, Buffer.alloc((32 << 20) - head.length - 1, 97), Buffer.from('文"]}\n')], 1);
  const read = reader(fixture.root, fixture.segments);
  const source = await openManifestSource(read, 's1');
  const result = await scanManifest(source.stream, { onEntry() {} });
  source.verifyEntries(result.entries);
  expect(read.open.mock.calls.slice(1)).toEqual([...fixture.segments].map(([key, data]) => [key, data.length]));
  expect(source.segmentKeys).toHaveLength(2);
  fixture.segments.delete(source.segmentKeys[1]!);
  const truncated = await openManifestSource(read, 's1');
  const seen = vi.fn();
  await expect(scanManifest(truncated.stream, { onEntry: seen })).rejects.toMatchObject({ kind: 'segment_missing' });
  expect(seen).toHaveBeenCalledOnce();
}, 30000);
