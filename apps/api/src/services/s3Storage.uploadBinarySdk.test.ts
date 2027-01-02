/**
 * `uploadBinary` against the real AWS SDK middleware stack (flexible checksums,
 * aws-chunked framing, signing, retries), with only the HTTP handler replaced by
 * an in-memory one. A local file that fails part-way through the read must:
 *   - reject the caller once, with the read error,
 *   - abort the PUT (a real handler otherwise waits on a body that never ends),
 *   - leave no rejected promise unobserved (the SDK hashes the body it is given,
 *     and that hash rejects with nothing awaiting it if that body errors),
 *   - destroy the file stream.
 * The mocked-client tests in s3Storage.uploadBinaryFile.test.ts cannot see any
 * of this: the checksum stream only exists inside the real stack.
 */
import { Readable } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({ failingStream: null as null | (() => import('node:stream').Readable) }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: ((...args: Parameters<typeof actual.createReadStream>) =>
      fsState.failingStream ? fsState.failingStream() : actual.createReadStream(...args)) as typeof actual.createReadStream,
  };
});

/** The handler's view of a request and its reply (shapes from @smithy/protocol-http). */
interface HttpRequest { body?: unknown }
interface HttpResponse { statusCode: number; headers: Record<string, string>; body: Readable }
const reply = (headers: Record<string, string> = {}): HttpResponse => ({ statusCode: 200, headers, body: Readable.from([]) });

/** What the handler saw, per request. */
interface Seen { aborted: boolean; bytes: number; ended: boolean }

/**
 * Behaves like NodeHttpHandler where it matters here: it consumes the body,
 * answers once the body ends, and rejects with an AbortError when the request's
 * signal fires. A body that neither ends nor is aborted leaves it pending, as a
 * real socket would until its timeout.
 */
function inMemoryHandler(seen: Seen[]) {
  return {
    metadata: { handlerProtocol: 'http/1.1' },
    destroy() {},
    updateHttpClientConfig() {},
    httpHandlerConfigs() { return {}; },
    handle(request: HttpRequest, options: { abortSignal?: AbortSignal } = {}) {
      const entry: Seen = { aborted: false, bytes: 0, ended: false };
      seen.push(entry);
      return new Promise<{ response: HttpResponse }>((resolve, reject) => {
        const signal = options.abortSignal;
        const onAbort = () => {
          entry.aborted = true;
          const err = new Error('Request aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        const body = request.body as Readable | undefined;
        if (!body || typeof body.on !== 'function') {
          resolve({ response: reply() });
          return;
        }
        body.on('data', (chunk: Buffer | string) => { entry.bytes += Buffer.byteLength(chunk); });
        body.on('end', () => {
          entry.ended = true;
          signal?.removeEventListener('abort', onAbort);
          resolve({ response: reply({ etag: '"x"' }) });
        });
      });
    },
  };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'breeze-s3-sdk-'));
  process.on('unhandledRejection', onUnhandled);
});
afterAll(async () => {
  process.off('unhandledRejection', onUnhandled);
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  unhandled.length = 0;
  fsState.failingStream = null;
  vi.stubEnv('S3_BUCKET', 'bucket');
  vi.stubEnv('S3_ACCESS_KEY', 'key');
  vi.stubEnv('S3_SECRET_KEY', 'secret');
  vi.stubEnv('S3_ENDPOINT', 'http://127.0.0.1:9');
  vi.stubEnv('S3_REGION', 'us-east-1');
});
afterEach(() => { vi.unstubAllEnvs(); });

async function clientWith(seen: Seen[]) {
  const storage = await import('./s3Storage');
  storage.__resetS3ClientForTests();
  const client = storage.__getS3ClientForTests();
  (client.config as unknown as { requestHandler: unknown }).requestHandler = inMemoryHandler(seen);
  return storage;
}

/** 8 KiB, then EIO, as a disk read error part-way through a file would. */
function eioAfter8KiB() {
  let sent = false;
  return new Readable({
    read() {
      if (!sent) { sent = true; this.push(Buffer.alloc(8 * 1024, 7)); return; }
      this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' }));
    },
  });
}

/** Lets pending SDK work and rejection tracking run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

describe('uploadBinary through the real SDK stack', { timeout: 30_000 }, () => {
  it('a read error part-way aborts the PUT, rejects once with that error, and leaves nothing unhandled', async () => {
    const seen: Seen[] = [];
    const { uploadBinary, S3OperationError } = await clientWith(seen);
    let source: Readable | undefined;
    fsState.failingStream = () => (source = eioAfter8KiB());
    const file = path.join(dir, 'eio.bin');
    await writeFile(file, Buffer.alloc(64 * 1024, 1));

    let rejections = 0;
    let caught: unknown;
    await uploadBinary(file, 'software/x', 'abc').then(
      () => undefined,
      (err) => { rejections += 1; caught = err; },
    );
    await settle();

    expect(unhandled).toEqual([]);
    expect(rejections).toBe(1);
    expect(caught).toBeInstanceOf(S3OperationError);
    expect((caught as Error).cause).toMatchObject({ code: 'EIO' });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.aborted && !s.ended)).toBe(true);
    expect(source?.destroyed).toBe(true);
  });

  it('a whole file goes through the same stack, framed and checksummed, and resolves', async () => {
    const seen: Seen[] = [];
    const { uploadBinary } = await clientWith(seen);
    const file = path.join(dir, 'ok.bin');
    await writeFile(file, Buffer.alloc(64 * 1024, 3));

    await expect(uploadBinary(file, 'software/x', 'abc')).resolves.toBeUndefined();
    await settle();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ aborted: false, ended: true });
    expect(seen[0]!.bytes).toBeGreaterThanOrEqual(64 * 1024);
    expect(unhandled).toEqual([]);
  });
});
