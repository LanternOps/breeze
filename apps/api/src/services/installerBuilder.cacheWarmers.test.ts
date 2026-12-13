import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13938: the regular-MSI cache warmer used to re-download and re-hash the
// whole MSI on every tick (every 270 s), blocking the event loop each time.
// It now re-checks the signed release identity (manifest pair, a few KB) and
// fetches bytes only when that identity changed, the cache is empty, or the
// last attempt failed. These tests pin both halves: no needless byte work,
// and no loosening of what may be served.
const { safeFetchFollowingRedirectsMock, readStreamPaths, hashLog } = vi.hoisted(() => ({
  safeFetchFollowingRedirectsMock: vi.fn((url: string) => globalThis.fetch(url)),
  readStreamPaths: [] as string[],
  hashLog: { sha256Hashes: 0, largestUpdate: 0 },
}));

vi.mock('./urlSafety', () => ({
  safeFetchFollowingRedirects: safeFetchFollowingRedirectsMock,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const createReadStream = ((path: unknown, ...rest: unknown[]) => {
    readStreamPaths.push(String(path));
    return (actual.createReadStream as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.createReadStream;
  return { ...actual, createReadStream, default: { ...actual, createReadStream } };
});

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const createHash = ((algorithm: string, options?: unknown) => {
    const hash = actual.createHash(algorithm, options as never);
    if (algorithm !== 'sha256') return hash;
    hashLog.sha256Hashes += 1;
    const update = hash.update.bind(hash) as (...args: unknown[]) => unknown;
    (hash as unknown as { update: unknown }).update = (data: { length: number }, ...rest: unknown[]) => {
      hashLog.largestUpdate = Math.max(hashLog.largestUpdate, data.length);
      update(data, ...rest);
      return hash;
    };
    return hash;
  }) as typeof actual.createHash;
  return { ...actual, createHash, default: { ...actual, createHash } };
});

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as builder from './installerBuilder';

const {
  fetchRegularMsi,
  startRegularMsiCacheWarmer,
  __stopRegularMsiCacheWarmer,
  __resetRegularMsiCache,
  assertMacosInstallerPkgsReachable,
  fetchVerifiedMacosPkg,
  __resetVerifiedMacosPkgCache,
} = builder;

const TICK_MS = 270_000;

type Signed = { manifest: Buffer; signature: Buffer; publicKey: string };

const keys = generateKeyPairSync('ed25519');
const publicDer = keys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
const PUBLIC_KEY = publicDer.subarray(publicDer.length - 32).toString('base64');

function signedManifest(asset: Buffer, opts: { release?: string; entry?: Record<string, unknown> } = {}): Signed {
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    repository: 'lanternops/breeze',
    release: opts.release ?? 'v1.2.3',
    assets: [{
      name: 'breeze-agent.msi',
      sha256: createHash('sha256').update(asset).digest('hex'),
      size: asset.length,
      platformTrust: 'windows-authenticode-required',
      ...opts.entry,
    }],
  }));
  return {
    manifest,
    signature: Buffer.from(sign(null, manifest, keys.privateKey).toString('base64')),
    publicKey: PUBLIC_KEY,
  };
}

/** Waits for the warmer's in-flight tick, including any real file I/O it does. */
async function settleWarm(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  const settle = (builder as { __settleRegularMsiWarm?: () => Promise<void> }).__settleRegularMsiWarm;
  if (settle) {
    await settle();
  } else {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  }
}

async function tick(count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await settleWarm();
  }
}

describe('regular MSI cache warmer: GitHub source (#13938)', () => {
  const originalEnv = process.env;
  let release: { version: string; asset: Buffer; signed: Signed; status?: number };

  const calls = (suffix: string) =>
    safeFetchFollowingRedirectsMock.mock.calls.filter(([url]) => String(url).endsWith(suffix)).length;
  const bodyFetches = () => calls('/breeze-agent.msi');
  const manifestFetches = () => calls('/release-artifact-manifest.json');

  function publish(asset: Buffer, opts: { version?: string; signedFor?: Buffer } = {}) {
    const version = opts.version ?? 'v1.2.3';
    release = { version, asset, signed: signedManifest(opts.signedFor ?? asset, { release: version }) };
  }

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'github',
      BINARY_VERSION: '1.2.3',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
    };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    safeFetchFollowingRedirectsMock.mockClear();
    __resetRegularMsiCache();
    publish(Buffer.from('msi-v1'));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (release.status) return new Response('boom', { status: release.status });
      const base = `/download/${release.version}`;
      if (!url.includes(base)) return new Response('not found', { status: 404 });
      if (url.endsWith('/breeze-agent.msi')) return new Response(new Uint8Array(release.asset));
      if (url.endsWith('/release-artifact-manifest.json')) return new Response(new Uint8Array(release.signed.manifest));
      if (url.endsWith('/release-artifact-manifest.json.ed25519')) return new Response(new Uint8Array(release.signed.signature));
      return new Response('not found', { status: 404 });
    }));
    hashLog.sha256Hashes = 0;
  });

  afterEach(() => {
    __stopRegularMsiCacheWarmer();
    __resetRegularMsiCache();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('ticks with an unchanged release identity fetch and hash the bytes exactly once', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(bodyFetches()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);
    const manifestsAfterBoot = manifestFetches();

    await tick(5);

    // The identity (signed manifest pair) was re-checked on every tick...
    expect(manifestFetches()).toBe(manifestsAfterBoot + 5);
    // ...but the bytes were neither re-downloaded nor re-hashed.
    expect(bodyFetches()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);

    // 5 ticks = 22.5 min, far past the 5 min TTL: the entry was kept warm, so
    // a request is a pure cache hit that touches no network at all.
    const before = safeFetchFollowingRedirectsMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(safeFetchFollowingRedirectsMock.mock.calls.length).toBe(before);
  });

  it('a new signed digest triggers exactly one more byte fetch, then serves the new bytes', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(bodyFetches()).toBe(1);

    publish(Buffer.from('msi-v1-republished'));
    const hashesBefore = hashLog.sha256Hashes; // publish() hashed the fixture itself
    await tick();
    expect(bodyFetches()).toBe(2);
    expect(hashLog.sha256Hashes).toBe(hashesBefore + 1);
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1-republished'));

    await tick(2);
    expect(bodyFetches()).toBe(2);
  });

  it('a different release version is a different identity: the old copy is not reused for it', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(bodyFetches()).toBe(1);

    // Same bytes, same digest, but now published (and pinned) as v1.2.4.
    process.env.BINARY_VERSION = '1.2.4';
    publish(Buffer.from('msi-v1'), { version: 'v1.2.4' });
    await tick();

    expect(bodyFetches()).toBe(2);
    expect(safeFetchFollowingRedirectsMock).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/download\/v1\.2\.4\/breeze-agent\.msi$/),
      expect.anything(),
    );
  });

  it('a failed re-check keeps the verified copy, retries next tick, and does not re-download once it recovers', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(bodyFetches()).toBe(1);

    release.status = 500;
    await tick();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/500/),
    );
    // Still inside the TTL of the last good refresh: a request is served from
    // the verified copy, not sent to the failing origin.
    const before = safeFetchFollowingRedirectsMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(safeFetchFollowingRedirectsMock.mock.calls.length).toBe(before);

    delete release.status;
    const manifestsBeforeRetry = manifestFetches();
    await tick();
    expect(manifestFetches()).toBe(manifestsBeforeRetry + 1); // retried
    expect(bodyFetches()).toBe(1); // identity unchanged: no byte refetch
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
  });

  it('a failed first warm is retried on the next tick, and the request-path fallback still works meanwhile', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    release.status = 500;
    startRegularMsiCacheWarmer();
    await settleWarm();
    await expect(fetchRegularMsi()).rejects.toThrow(/500/);

    delete release.status;
    // A request before the next tick does its own bounded fetch.
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(bodyFetches()).toBe(1);

    await tick();
    expect(bodyFetches()).toBe(1);
  });

  it('the next tick fetches bytes again when the cache is empty after a failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    release.status = 500;
    startRegularMsiCacheWarmer();
    await settleWarm();
    const manifestsAfterFailure = manifestFetches();

    delete release.status;
    await tick();
    expect(manifestFetches()).toBeGreaterThan(manifestsAfterFailure);
    expect(bodyFetches()).toBe(1);
    const before = safeFetchFollowingRedirectsMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(safeFetchFollowingRedirectsMock.mock.calls.length).toBe(before);
  });

  it('bytes that do not match a new signed digest are refused and never cached', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm();

    // The manifest now signs a different digest than the bytes served.
    // Same size, different bytes.
    publish(Buffer.from('msi-v2-tampered!'), { signedFor: Buffer.from('msi-v2-authentic') });
    await tick();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/digest mismatch/),
    );
    // The tampered bytes are never served; the copy verified against the
    // previous signed manifest is not extended, so once its TTL lapses the
    // request path fetches for itself and surfaces the same refusal as today.
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(fetchRegularMsi()).rejects.toThrow(/digest mismatch/);
  });
});

describe('regular MSI cache warmer: local source (#13938)', () => {
  const originalEnv = process.env;
  let root: string;
  let binaryDir: string;
  let msiPath: string;

  function stage(asset: Buffer, signedFor: Buffer = asset) {
    writeFileSync(msiPath, asset);
    const signed = signedManifest(signedFor, { entry: { edition: 'hosted' } });
    writeFileSync(join(root, 'release-artifact-manifest.json'), signed.manifest);
    writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), signed.signature);
  }
  const msiReads = () => readStreamPaths.filter((p) => p === msiPath).length;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'breeze-msi-warmer-'));
    binaryDir = join(root, 'bin');
    mkdirSync(binaryDir, { recursive: true });
    msiPath = join(binaryDir, 'breeze-agent.msi');
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'local',
      BINARY_VERSION: '1.2.3',
      BINARY_EDITION: 'hosted',
      AGENT_BINARY_DIR: binaryDir,
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
    };
    delete process.env.S3_BUCKET;
    delete process.env.S3_ACCESS_KEY;
    delete process.env.S3_SECRET_KEY;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    __resetRegularMsiCache();
    readStreamPaths.length = 0;
    hashLog.sha256Hashes = 0;
    hashLog.largestUpdate = 0;
  });

  afterEach(() => {
    __stopRegularMsiCacheWarmer();
    __resetRegularMsiCache();
    process.env = originalEnv;
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('ticks with an unchanged file and manifest read and hash the MSI exactly once', async () => {
    const asset = Buffer.from('local-msi');
    stage(asset);
    hashLog.sha256Hashes = 0;
    startRegularMsiCacheWarmer();
    await settleWarm();
    await expect(fetchRegularMsi()).resolves.toEqual(asset);
    expect(msiReads()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);

    await tick(4);
    expect(msiReads()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);
  });

  it('a touched file (new mtime) is re-read and re-verified once', async () => {
    const asset = Buffer.from('local-msi');
    stage(asset);
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(msiReads()).toBe(1);

    const later = new Date(Date.now() + 3_600_000);
    utimesSync(msiPath, later, later);
    await tick();
    expect(msiReads()).toBe(2);
    await tick();
    expect(msiReads()).toBe(2);
    await expect(fetchRegularMsi()).resolves.toEqual(asset);
  });

  it('a restaged release (new bytes + manifest) is picked up on the next tick', async () => {
    stage(Buffer.from('local-msi'));
    startRegularMsiCacheWarmer();
    await settleWarm();

    stage(Buffer.from('local-msi-v2'));
    await tick();
    expect(msiReads()).toBe(2);
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('local-msi-v2'));
  });

  it('a replaced file that fails the signed digest is refused and never cached', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const asset = Buffer.from('local-msi');
    stage(asset);
    startRegularMsiCacheWarmer();
    await settleWarm();

    writeFileSync(msiPath, Buffer.from('local-mXX'));
    await tick();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/digest mismatch/),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(fetchRegularMsi()).rejects.toThrow(/digest mismatch/);
  });

  it('streams the file through the hash in chunk-sized steps', async () => {
    const asset = Buffer.alloc(1024 * 1024 + 123, 0x5a);
    stage(asset);
    hashLog.largestUpdate = 0;
    startRegularMsiCacheWarmer();
    await settleWarm();

    await expect(fetchRegularMsi()).resolves.toEqual(asset);
    expect(hashLog.largestUpdate).toBeGreaterThan(0);
    expect(hashLog.largestUpdate).toBeLessThanOrEqual(64 * 1024);
  });
});

describe('macOS pkg cache warmer (#13938)', () => {
  const originalEnv = process.env;
  const PKG_TRUST = {
    platformTrust: 'macos-developer-id-notarization-required',
    edition: 'self-host',
    signingIdentity: 'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)',
    signingTeamId: 'D8W6N2JYMA',
  };

  function signedPkgManifest(pkgs: Record<string, Buffer>): Signed {
    const manifest = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      repository: 'lanternops/breeze',
      release: 'v1.2.3',
      assets: Object.entries(pkgs).map(([name, bytes]) => ({
        name,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        ...PKG_TRUST,
      })),
    }));
    return {
      manifest,
      signature: Buffer.from(sign(null, manifest, keys.privateKey).toString('base64')),
      publicKey: PUBLIC_KEY,
    };
  }

  afterEach(() => {
    __stopRegularMsiCacheWarmer();
    __resetVerifiedMacosPkgCache();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('GitHub source', () => {
    type Release = { pkgs: Record<string, Buffer>; signed: Signed };
    let release: Release;
    let held: { url: string; release: Release; resolve: (r: Response) => void }[];
    let holdManifests: boolean;

    function publish(tag: string): Release {
      const pkgs = {
        'breeze-agent-darwin-amd64.pkg': Buffer.from(`amd64-${tag}`),
        'breeze-agent-darwin-arm64.pkg': Buffer.from(`arm64-${tag}`),
      };
      return { pkgs, signed: signedPkgManifest(pkgs) };
    }
    const manifestResponse = (url: string, r: Release) =>
      new Response(new Uint8Array(url.endsWith('.ed25519') ? r.signed.signature : r.signed.manifest));

    beforeEach(() => {
      process.env = {
        ...originalEnv,
        BINARY_SOURCE: 'github',
        BINARY_VERSION: '1.2.3',
        RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
      };
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
      __resetVerifiedMacosPkgCache();
      release = publish('v1');
      held = [];
      holdManifests = false;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.includes('release-artifact-manifest.json')) {
          if (holdManifests) {
            const snapshot = release;
            return new Promise<Response>((resolve) => held.push({ url, release: snapshot, resolve }));
          }
          return manifestResponse(url, release);
        }
        for (const [name, bytes] of Object.entries(release.pkgs)) {
          if (url.endsWith(`/${name}`)) return new Response(new Uint8Array(bytes));
        }
        return new Response('not found', { status: 404 });
      }));
    });

    it('a slow identity re-check never overwrites a newer copy a request cached meanwhile', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await assertMacosInstallerPkgsReachable(); // caches v1, arms the warmer

      // The warmer's tick starts its identity re-check; the manifest answer stalls.
      holdManifests = true;
      await vi.advanceTimersByTimeAsync(270_000);
      expect(held.length).toBeGreaterThan(0);

      // The v1 entry lapses; v2 is published; a request refetches and caches v2.
      await vi.advanceTimersByTimeAsync(31_000);
      holdManifests = false;
      release = publish('v2');
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({
        buffer: Buffer.from('arm64-v2'),
      });

      // The stalled re-check now completes against the v1 manifest it asked for
      // and finds the v1 copy it started with "current". It must not write that
      // copy back over the v2 one.
      for (const h of held) h.resolve(manifestResponse(h.url, h.release));
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i++) await Promise.resolve();

      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({
        buffer: Buffer.from('arm64-v2'),
      });
    });
  });

  describe('local source (disk)', () => {
    let root: string;
    let binaryDir: string;
    const pkgPath = (arch: string) => join(binaryDir, `breeze-agent-darwin-${arch}.pkg`);
    const pkgReads = () => readStreamPaths.filter((p) => p.endsWith('.pkg')).length;

    function stage(tag: string) {
      const pkgs = {
        'breeze-agent-darwin-amd64.pkg': Buffer.from(`amd64-${tag}`),
        'breeze-agent-darwin-arm64.pkg': Buffer.from(`arm64-${tag}`),
      };
      for (const [name, bytes] of Object.entries(pkgs)) writeFileSync(join(binaryDir, name), bytes);
      const signed = signedPkgManifest(pkgs);
      writeFileSync(join(root, 'release-artifact-manifest.json'), signed.manifest);
      writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), signed.signature);
    }

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'breeze-pkg-warmer-'));
      binaryDir = join(root, 'bin');
      mkdirSync(binaryDir, { recursive: true });
      process.env = {
        ...originalEnv,
        BINARY_SOURCE: 'local',
        BINARY_VERSION: '1.2.3',
        BINARY_EDITION: 'self-host',
        AGENT_BINARY_DIR: binaryDir,
        RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
      };
      delete process.env.S3_BUCKET;
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
      __resetVerifiedMacosPkgCache();
      readStreamPaths.length = 0;
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    /** The macOS warmer has no settle hook; let its real file I/O finish. */
    async function macosTick(): Promise<void> {
      await vi.advanceTimersByTimeAsync(270_000);
      for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
    }

    it('unchanged staged pkgs are read once, then only re-checked; a touched pkg is re-read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      stage('v1');
      await assertMacosInstallerPkgsReachable();
      expect(pkgReads()).toBe(2);

      await macosTick();
      await macosTick();
      expect(pkgReads()).toBe(2);

      const later = new Date(Date.now() + 3_600_000);
      utimesSync(pkgPath('arm64'), later, later);
      await macosTick();
      expect(pkgReads()).toBe(3);
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({
        buffer: Buffer.from('arm64-v1'),
      });
    });
  });
});
