/**
 * #14327 item 1: `uploadBinary` streams a local file. A file that is missing, or
 * that goes away before the SDK reads it, must reject the upload; it must never
 * surface as an uncaught stream error, on which the API process exits.
 */
import { unlinkSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMock = vi.fn();
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class S3Client {
    send = sendMock;
    middlewareStack = { addRelativeTo: vi.fn() };
  },
  PutObjectCommand: class PutObjectCommand { constructor(public input: { Body: AsyncIterable<unknown> }) {} },
  GetObjectCommand: class {},
  HeadObjectCommand: class {},
  DeleteObjectCommand: class {},
  DeleteObjectsCommand: class {},
}));

const uncaught: unknown[] = [];
const onUncaught = (err: unknown) => { uncaught.push(err); };
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'breeze-s3-upload-'));
  process.on('uncaughtException', onUncaught);
});
afterAll(async () => {
  process.off('uncaughtException', onUncaught);
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  uncaught.length = 0;
  sendMock.mockReset();
  vi.stubEnv('S3_BUCKET', 'bucket');
  vi.stubEnv('S3_ACCESS_KEY', 'key');
  vi.stubEnv('S3_SECRET_KEY', 'secret');
  vi.stubEnv('S3_ENDPOINT', 'http://127.0.0.1:9');
  vi.stubEnv('S3_REGION', 'us-east-1');
});

/** Reads the body the way the SDK does, after a delay. */
function sendThatReadsLater() {
  sendMock.mockImplementation(async (command: { input: { Body: AsyncIterable<unknown> } }) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    for await (const _chunk of command.input.Body) { /* drain */ }
    return {};
  });
}

describe('uploadBinary with a local file that is not there', { timeout: 30_000 }, () => {
  it('rejects for a missing file, with no uncaught stream error', async () => {
    sendThatReadsLater();
    const { uploadBinary } = await import('./s3Storage');
    await expect(uploadBinary(path.join(dir, 'missing.bin'), 'software/x')).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(uncaught).toEqual([]);
  });

  it('rejects when the file goes away before its stream opens, with no uncaught stream error', async () => {
    sendThatReadsLater();
    const file = path.join(dir, 'vanishing.bin');
    await writeFile(file, Buffer.alloc(1024, 1));
    const { uploadBinary } = await import('./s3Storage');
    const upload = uploadBinary(file, 'software/x');
    // Before the stream's asynchronous open: what a concurrent cleanup does.
    unlinkSync(file);
    await expect(upload).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(uncaught).toEqual([]);
  });

  it('uploads a file that is there', async () => {
    sendThatReadsLater();
    const file = path.join(dir, 'present.bin');
    await writeFile(file, Buffer.alloc(1024, 2));
    const { uploadBinary } = await import('./s3Storage');
    await expect(uploadBinary(file, 'software/x', 'abc')).resolves.toBeUndefined();
    expect(sendMock.mock.calls[0]![0].input).toMatchObject({ Bucket: 'bucket', Key: 'software/x', ContentLength: 1024 });
  });
});
