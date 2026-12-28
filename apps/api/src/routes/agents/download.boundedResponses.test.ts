import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Public installer and binary downloads: the cached installer is served without
// a per-response copy, disk streams honour back-pressure, and the number of
// responses in flight at once is capped across the process.

const { fetchVerifiedMacosPkgMock, fetchVerifiedHelperInstallerMock, openedStreams } = vi.hoisted(() => ({
  fetchVerifiedMacosPkgMock: vi.fn(),
  fetchVerifiedHelperInstallerMock: vi.fn(),
  openedStreams: [] as Array<{ bytesRead: number; destroyed: boolean }>,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: ((...args: Parameters<typeof actual.createReadStream>) => {
      const stream = actual.createReadStream(...args);
      openedStreams.push(stream);
      return stream;
    }) as typeof actual.createReadStream,
  };
});

vi.mock('../../services/installerBuilder', () => ({
  fetchVerifiedMacosPkg: fetchVerifiedMacosPkgMock,
  fetchVerifiedHelperInstaller: fetchVerifiedHelperInstallerMock,
}));

vi.mock('../../services/s3Storage', () => ({
  isS3Configured: vi.fn(() => false),
  getPresignedUrl: vi.fn(),
  getObjectStream: vi.fn(),
  isS3NotFound: () => false,
}));

vi.mock('../../services/binarySource', () => ({
  getBinarySource: vi.fn(() => 'local'),
  getGithubReleaseVersion: vi.fn(() => 'latest'),
  getGithubAgentUrl: vi.fn(),
  getGithubAgentPkgUrl: vi.fn(),
  getGithubHelperUrl: vi.fn(),
  getGithubUserHelperUrl: vi.fn(),
  getGithubWatchdogUrl: vi.fn(),
  getGithubBackupUrl: vi.fn(),
  HELPER_FILENAMES: {
    linux: 'breeze-desktop-helper-linux-amd64',
    darwin: 'breeze-desktop-helper-darwin',
    windows: 'breeze-desktop-helper-windows.exe',
  },
}));

vi.mock('../../services', () => ({ getRedis: vi.fn(() => ({})) }));
vi.mock('../../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 100, resetAt: new Date() })),
}));
vi.mock('../../services/promotedAgentVersion', () => ({
  getPromotedComponentVersion: vi.fn(async () => null),
  getRegisteredComponentVersion: vi.fn(async () => null),
}));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { downloadRoutes } from './download';
import { getObjectStream, isS3Configured } from '../../services/s3Storage';

// Loaded through a variable so the suite also runs against a tree without it.
const STATS_MODULE = '../../services/publicDownloadResponses';
async function refusedCount(): Promise<number | null> {
  const mod = await import(/* @vite-ignore */ STATS_MODULE).catch(() => null);
  return mod ? (mod.getPublicDownloadStats().refusedBusy as number) : null;
}

const MiB = 1024 * 1024;
const helperBuffer = Buffer.alloc(4 * MiB, 7);
const pkgBuffer = Buffer.alloc(2 * MiB, 9);

function artifactFor(name: string, size: number) {
  return {
    assetName: name,
    sha256: 'a'.repeat(64),
    size,
    release: 'v1.2.3',
    repository: 'example/breeze',
    platformTrust: 'macos-developer-id-notarization-required',
    intendedUse: null,
    edition: 'self-host',
    signingIdentity: 'Developer ID Installer: Example (TEAMID1234)',
    signingTeamId: 'TEAMID1234',
  };
}

async function readAll(res: Response): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  const reader = res.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let tmp: string;
const originalAgentDir = process.env.AGENT_BINARY_DIR;
const originalCap = process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
const held: Response[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'breeze-dl-bounds-'));
  process.env.AGENT_BINARY_DIR = tmp;
  writeFileSync(join(tmp, 'breeze-agent-linux-amd64'), Buffer.alloc(16 * MiB, 1));
  openedStreams.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fetchVerifiedHelperInstallerMock.mockImplementation(async () => ({
    buffer: helperBuffer,
    artifact: artifactFor('helper', helperBuffer.length),
  }));
  fetchVerifiedMacosPkgMock.mockImplementation(async (arch: string) => ({
    buffer: pkgBuffer,
    artifact: artifactFor(`breeze-agent-darwin-${arch}.pkg`, pkgBuffer.length),
  }));
});

afterEach(async () => {
  // Release any response a test left open so its slot does not leak.
  await Promise.all(held.splice(0).map((res) => res.body?.cancel().catch(() => undefined)));
  rmSync(tmp, { recursive: true, force: true });
  if (originalAgentDir === undefined) delete process.env.AGENT_BINARY_DIR;
  else process.env.AGENT_BINARY_DIR = originalAgentDir;
  if (originalCap === undefined) delete process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT;
  else process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = originalCap;
  vi.restoreAllMocks();
});

describe('cached installers are served without a per-response copy', () => {
  it('Helper installer: every chunk is a view of the cached buffer', async () => {
    const res = await downloadRoutes.request('/download/helper/linux/amd64');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(helperBuffer.length));

    const chunks = await readAll(res);
    expect(chunks.reduce((n, c) => n + c.byteLength, 0)).toBe(helperBuffer.length);
    for (const chunk of chunks) expect(chunk.buffer).toBe(helperBuffer.buffer);
  });

  it('macOS package: every chunk is a view of the cached buffer, sent in bounded chunks', async () => {
    const res = await downloadRoutes.request('/download/darwin/arm64/pkg');
    expect(res.status).toBe(200);

    const chunks = await readAll(res);
    expect(chunks.reduce((n, c) => n + c.byteLength, 0)).toBe(pkgBuffer.length);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.buffer).toBe(pkgBuffer.buffer);
      expect(chunk.byteLength).toBeLessThanOrEqual(256 * 1024);
    }
  });
});

describe('disk-streamed binaries honour back-pressure', () => {
  it('reads only a bounded window of the file ahead of a reader that is not reading', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64');
    held.push(res);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(16 * MiB));

    await sleep(300);
    expect(openedStreams).toHaveLength(1);
    expect(openedStreams[0]!.bytesRead).toBeLessThan(2 * MiB);

    // and the bytes still all arrive once the reader drains
    const chunks = await readAll(held.pop()!);
    expect(chunks.reduce((n, c) => n + c.byteLength, 0)).toBe(16 * MiB);
  });

  it('closes the file when the reader goes away', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64');
    await res.body!.cancel();
    await sleep(20);
    expect(openedStreams[0]!.destroyed).toBe(true);
  });
});

describe('responses in flight are capped across the process', () => {
  it('refuses past the cap with 503 and Retry-After, counts it, and admits again once a response ends', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '2';
    const before = (await refusedCount()) ?? 0;

    const first = await downloadRoutes.request('/download/helper/linux/amd64');
    const second = await downloadRoutes.request('/download/linux/amd64');
    held.push(first, second);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    // Different route, same process-wide cap.
    const third = await downloadRoutes.request('/download/darwin/amd64/pkg');
    expect(third.status).toBe(503);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refusedCount()).toBe(before + 1);

    // A response read to the end frees its slot.
    await readAll(held.shift()!);
    const fourth = await downloadRoutes.request('/download/darwin/amd64/pkg');
    held.push(fourth);
    expect(fourth.status).toBe(200);

    // A cancelled response frees its slot too.
    await held.shift()!.body!.cancel();
    const fifth = await downloadRoutes.request('/download/helper/linux/amd64');
    held.push(fifth);
    expect(fifth.status).toBe(200);
  });

  it('does not take a slot for a HEAD request, which sends no body', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const head1 = await downloadRoutes.request('/download/linux/amd64', { method: 'HEAD' });
    const head2 = await downloadRoutes.request('/download/helper/linux/amd64', { method: 'HEAD' });
    expect(head1.status).toBe(200);
    expect(head2.status).toBe(200);
    expect(head1.headers.get('content-length')).toBe(String(16 * MiB));
    expect(openedStreams).toHaveLength(0);
    const ok = await downloadRoutes.request('/download/linux/amd64');
    held.push(ok);
    expect(ok.status).toBe(200);
  });

  it('does not take a slot for a refusal that sends no installer (bad arch)', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const bad = await downloadRoutes.request('/download/helper/linux/sparc');
    expect(bad.status).toBe(400);
    const ok = await downloadRoutes.request('/download/helper/linux/amd64');
    held.push(ok);
    expect(ok.status).toBe(200);
  });
});

describe('cached installer routes take the slot before fetching the installer', () => {
  it('a request refused at the cap does not fetch the installer', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const first = await downloadRoutes.request('/download/linux/amd64');
    held.push(first);
    expect(first.status).toBe(200);
    fetchVerifiedHelperInstallerMock.mockClear();
    fetchVerifiedMacosPkgMock.mockClear();

    const helper = await downloadRoutes.request('/download/helper/linux/amd64');
    const pkg = await downloadRoutes.request('/download/darwin/arm64/pkg');
    expect([helper.status, pkg.status]).toEqual([503, 503]);
    expect(fetchVerifiedHelperInstallerMock).not.toHaveBeenCalled();
    expect(fetchVerifiedMacosPkgMock).not.toHaveBeenCalled();
  });

  it('a failed installer fetch releases the slot it took', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    fetchVerifiedHelperInstallerMock.mockRejectedValueOnce(new Error('manifest digest mismatch'));
    const failed = await downloadRoutes.request('/download/helper/linux/amd64');
    expect(failed.status).toBe(503);
    expect(failed.headers.get('retry-after')).toBe('30');
    const ok = await downloadRoutes.request('/download/helper/linux/amd64');
    held.push(ok);
    expect(ok.status).toBe(200);
  });
});

describe('streamed object-storage downloads take the slot before opening the object', () => {
  beforeEach(() => {
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getObjectStream).mockReset();
  });
  afterEach(() => {
    vi.mocked(isS3Configured).mockReturnValue(false);
    vi.mocked(getObjectStream).mockReset();
  });

  // The agent binary would redirect to object storage here, so the Helper
  // installer (served from its cached buffer) holds the slot instead.
  const objectOf = (bytes: Buffer) => ({ body: Readable.from([bytes]), contentLength: bytes.length });

  it('a request refused at the cap opens no object-storage read', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const first = await downloadRoutes.request('/download/helper/linux/amd64');
    held.push(first);
    expect(first.status).toBe(200);
    vi.mocked(getObjectStream).mockImplementation(async () => objectOf(Buffer.from('watchdog')));

    const refused = await downloadRoutes.request('/download/watchdog/linux/amd64');
    expect(refused.status).toBe(503);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(getObjectStream).not.toHaveBeenCalled();
  });

  it('streams the object while holding the slot, and frees it when the response ends', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const bytes = Buffer.from('watchdog bytes');
    vi.mocked(getObjectStream).mockImplementation(async () => objectOf(bytes));

    const served = await downloadRoutes.request('/download/watchdog/linux/amd64');
    expect(served.status).toBe(200);
    const meanwhile = await downloadRoutes.request('/download/watchdog/linux/amd64');
    expect(meanwhile.status).toBe(503);
    expect(Buffer.concat(await readAll(served)).equals(bytes)).toBe(true);

    const after = await downloadRoutes.request('/download/watchdog/linux/amd64');
    held.push(after);
    expect(after.status).toBe(200);
  });

  it('an object-storage fault releases the slot it took', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    vi.mocked(getObjectStream).mockRejectedValueOnce(new Error('socket hang up'));
    const failed = await downloadRoutes.request('/download/watchdog/linux/amd64');
    expect(failed.status).toBe(500);

    const ok = await downloadRoutes.request('/download/helper/linux/amd64');
    held.push(ok);
    expect(ok.status).toBe(200);
  });

  it('a missing object releases the slot, so the disk fallback can take one', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    writeFileSync(join(tmp, 'breeze-watchdog-linux-amd64'), Buffer.from('disk watchdog'));
    vi.mocked(getObjectStream).mockResolvedValueOnce({ body: null, contentLength: null });

    const fallback = await downloadRoutes.request('/download/watchdog/linux/amd64');
    held.push(fallback);
    expect(fallback.status).toBe(200);
  });

  it('a HEAD request takes no slot', async () => {
    process.env.PUBLIC_DOWNLOAD_MAX_IN_FLIGHT = '1';
    const first = await downloadRoutes.request('/download/helper/linux/amd64');
    held.push(first);
    vi.mocked(getObjectStream).mockImplementation(async () => objectOf(Buffer.from('watchdog')));

    const head = await downloadRoutes.request('/download/watchdog/linux/amd64', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String('watchdog'.length));
  });
});

describe('a streamed object-storage read that stalls before responding does not hold its slot', () => {
  beforeEach(() => {
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getObjectStream).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(isS3Configured).mockReturnValue(false);
    vi.mocked(getObjectStream).mockReset();
  });

  const inFlight = async () =>
    (await import('../../services/publicDownloadResponses')).getPublicDownloadStats().inFlight;

  // Object storage that never answers: it settles only when the caller aborts.
  const stalledRead = (_key: string, signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      if (!signal) return;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  it('gives the slot back when the client goes away while the read is pending', async () => {
    const before = await inFlight();
    vi.mocked(getObjectStream).mockImplementation(stalledRead as typeof getObjectStream);
    const client = new AbortController();
    void downloadRoutes.request('/download/watchdog/linux/amd64', { signal: client.signal });
    await vi.waitFor(() => expect(getObjectStream).toHaveBeenCalled());
    expect(await inFlight()).toBe(before + 1);

    client.abort();
    await vi.waitFor(async () => expect(await inFlight()).toBe(before), { timeout: 500 });
  });

  it('gives the slot back when the read passes the pre-response deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = await inFlight();
    vi.mocked(getObjectStream).mockImplementation(stalledRead as typeof getObjectStream);
    const pending = downloadRoutes.request('/download/watchdog/linux/amd64');
    for (let i = 0; i < 50 && !vi.mocked(getObjectStream).mock.calls.length; i++) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(getObjectStream).toHaveBeenCalled();
    expect(await inFlight()).toBe(before + 1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(await inFlight()).toBe(before);
    expect((await pending).status).toBe(500);
  });

  it('does not cut a body that is already streaming when the deadline passes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let seen: AbortSignal | undefined;
    vi.mocked(getObjectStream).mockImplementation((async (_key: string, signal?: AbortSignal) => {
      seen = signal;
      return objectOf(Buffer.from('watchdog bytes'));
    }) as typeof getObjectStream);
    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');
    held.push(res);
    expect(res.status).toBe(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen?.aborted).toBe(false);
  });

  const objectOf = (bytes: Buffer) => ({ body: Readable.from([bytes]), contentLength: bytes.length });
});
