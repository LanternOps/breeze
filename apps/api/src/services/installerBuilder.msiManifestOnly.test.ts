import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';

// #13938: the background MSI warmer used to download and hash the whole
// installer on every 270 s tick. On the GitHub source a refresh now verifies
// the signed manifest pair on every tick, and downloads the body only when the
// signed identity of the MSI changed. These tests pin that, the fail-closed
// paths, the accepted behaviour change, the unchanged local-disk path, and the
// cache's concurrency contract: requests join the refresh in flight, no
// refresh waits on an older one, a late success or failure cannot overwrite
// or evict a newer entry, and the old buffer is not held during a replacement.

const { safeFetchMock } = vi.hoisted(() => ({
  safeFetchMock: vi.fn((url: string, _options?: { signal?: AbortSignal }) => globalThis.fetch(url)),
}));
vi.mock('./urlSafety', () => ({ safeFetchFollowingRedirects: safeFetchMock }));

import {
  __resetRegularMsiCache,
  __stopRegularMsiCacheWarmer,
  buildWindowsInstallerZip,
  fetchRegularMsi,
  startRegularMsiCacheWarmer,
} from './installerBuilder';
import { FETCH_BACKOFF_FIRST_MS, FETCH_BACKOFF_MAX_MS } from './fetchBackoff';
import { fetchVerifiedGithubReleaseArtifact } from './releaseArtifactManifest';

const TICK_MS = 5 * 60 * 1000 - 30_000;
const TTL_MS = 5 * 60 * 1000;
const SIZE = 64 * 1024;

const keys = generateKeyPairSync('ed25519');
const otherKeys = generateKeyPairSync('ed25519');
function rawPublicKey(publicKey: typeof keys.publicKey): string {
  const der = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return der.subarray(der.length - 32).toString('base64');
}
const PUBLIC_KEY = rawPublicKey(keys.publicKey);

function installer(seed: number, size = SIZE): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

const BASE_ENTRY = { platformTrust: 'windows-authenticode-required', edition: 'self-host' };

type Kind = 'manifest' | 'signature' | 'msi';

// A fake GitHub release. Responses are built from the state at the moment a
// request is answered, and any request can be held until the test releases it.
const upstream = {
  manifest: Buffer.alloc(0) as Buffer,
  signature: Buffer.alloc(0) as Buffer,
  msi: null as Buffer | null,
  calls: { manifest: [] as string[], signature: [] as string[], msi: [] as string[] },
};
const pendingGates: Record<Kind, Array<Promise<Response | undefined>>> = { manifest: [], signature: [], msi: [] };

function signManifest(manifest: Buffer, privateKey = keys.privateKey): Buffer {
  return Buffer.from(sign(null, manifest, privateKey).toString('base64'));
}

function publish(args: {
  bytes: Buffer;
  entry?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  assets?: Record<string, unknown>[];
  body?: Buffer | null;
  privateKey?: typeof keys.privateKey;
}): void {
  const entry = {
    name: 'breeze-agent.msi',
    sha256: createHash('sha256').update(args.bytes).digest('hex'),
    size: args.bytes.length,
    ...BASE_ENTRY,
    ...args.entry,
  };
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    repository: 'lanternops/breeze',
    release: 'v1.2.3',
    assets: args.assets ?? [entry],
    ...args.manifest,
  }));
  upstream.manifest = manifest;
  upstream.signature = signManifest(manifest, args.privateKey);
  upstream.msi = args.body === undefined ? args.bytes : args.body;
}

function kindOf(url: string): Kind | null {
  if (url.endsWith('/release-artifact-manifest.json')) return 'manifest';
  if (url.endsWith('/release-artifact-manifest.json.ed25519')) return 'signature';
  if (url.endsWith('/breeze-agent.msi')) return 'msi';
  return null;
}

function answer(kind: Kind): Response {
  if (kind === 'manifest') return new Response(new Uint8Array(upstream.manifest));
  if (kind === 'signature') return new Response(new Uint8Array(upstream.signature));
  return upstream.msi ? new Response(new Uint8Array(upstream.msi)) : new Response('gone', { status: 404 });
}

/** Holds the next request of `kind`; release() answers it (with `override` if given). */
function hold(kind: Kind): { release: (override?: Response) => void } {
  let release!: (override?: Response) => void;
  const gate = new Promise<Response | undefined>((resolve) => { release = resolve; });
  pendingGates[kind].push(gate);
  return { release };
}

const fetchMock = vi.fn(async (url: string) => {
  const kind = kindOf(url);
  if (!kind) return new Response('not found', { status: 404 });
  upstream.calls[kind].push(url);
  const gate = pendingGates[kind].shift();
  if (gate) {
    const override = await gate;
    if (override) return override;
  }
  return answer(kind);
});

const downloads = () => upstream.calls.msi.length;
const manifestFetches = () => upstream.calls.manifest.length;
const signatureFetches = () => upstream.calls.signature.length;

async function flush(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition never became true');
}

function track<T>(promise: Promise<T>) {
  const state = { done: false, value: undefined as T | undefined, error: undefined as unknown };
  promise.then(
    (value) => { state.done = true; state.value = value; },
    (error) => { state.done = true; state.error = error; },
  );
  return state;
}

/** Fires one warmer tick. The refresh is published synchronously. */
/** Past the longest pause after a failed fetch (#13959). */
function afterPause(): void {
  vi.setSystemTime(Date.now() + FETCH_BACKOFF_MAX_MS);
}

function tick(): void {
  vi.advanceTimersByTime(TICK_MS);
}

function githubEnv(extra: Record<string, string | undefined> = {}): void {
  process.env.BINARY_SOURCE = 'github';
  process.env.BINARY_VERSION = '1.2.3';
  process.env.RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS = PUBLIC_KEY;
  delete process.env.BINARY_GITHUB_REPOSITORY;
  delete process.env.GITHUB_REPO;
  delete process.env.BREEZE_BINARIES_VERSION;
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const originalEnv = process.env;

beforeEach(() => {
  process.env = { ...originalEnv };
  upstream.calls = { manifest: [], signature: [], msi: [] };
  pendingGates.manifest = [];
  pendingGates.signature = [];
  pendingGates.msi = [];
  safeFetchMock.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  __resetRegularMsiCache();
  // Only the warmer's interval and the clock are faked; setImmediate and the
  // stream machinery run for real.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  __stopRegularMsiCacheWarmer();
  // Release anything a test left held so no fetch outlives it.
  for (const kind of ['manifest', 'signature', 'msi'] as const) pendingGates[kind] = [];
  await flush(5);
  __resetRegularMsiCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = originalEnv;
});

describe('GitHub MSI: verification on every tick, body only on a changed identity', () => {
  it('downloads the MSI once across several ticks while the signed identity is unchanged', async () => {
    githubEnv();
    publish({ bytes: installer(1) });

    startRegularMsiCacheWarmer();
    const first = await fetchRegularMsi();
    expect(first).toEqual(installer(1));

    for (let i = 0; i < 3; i++) {
      tick();
      await expect(fetchRegularMsi()).resolves.toBe(first);
    }

    expect(downloads()).toBe(1);
    // The signed pair is fetched (and verified) on every refresh.
    expect(manifestFetches()).toBe(4);
    expect(signatureFetches()).toBe(4);
  });

  it('verifies the signature on every tick: an unchanged manifest with a bad signature fails closed', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();
    tick();
    await fetchRegularMsi();

    // Same manifest bytes, signature by a key the server does not trust.
    upstream.signature = signManifest(upstream.manifest, otherKeys.privateKey);
    tick();
    await expect(fetchRegularMsi()).rejects.toThrow(/signature/i);
    // The failed refresh evicted the copy: the next request refetches and is refused too.
    await expect(fetchRegularMsi()).rejects.toThrow(/signature/i);
    expect(downloads()).toBe(1);
  });

  const changes: Array<{
    name: string;
    change: () => { expected: Buffer } | { rejects: RegExp };
  }> = [
    {
      name: 'digest',
      change: () => { publish({ bytes: installer(2) }); return { expected: installer(2) }; },
    },
    {
      name: 'size',
      change: () => { publish({ bytes: installer(1, SIZE + 1) }); return { expected: installer(1, SIZE + 1) }; },
    },
    {
      name: 'release (unpinned)',
      change: () => {
        publish({ bytes: installer(1), manifest: { release: 'v1.2.4' } });
        return { expected: installer(1) };
      },
    },
    {
      name: 'release (pinned elsewhere)',
      change: () => {
        publish({ bytes: installer(1), manifest: { release: 'v1.2.4' } });
        return { rejects: /release/i };
      },
    },
    {
      name: 'repository spelling',
      change: () => {
        publish({ bytes: installer(1), manifest: { repository: 'LanternOps/breeze' } });
        return { expected: installer(1) };
      },
    },
    {
      name: 'repository',
      change: () => {
        publish({ bytes: installer(1), manifest: { repository: 'someone/else' } });
        return { rejects: /repository mismatch/ };
      },
    },
    {
      name: 'pin',
      change: () => { delete process.env.BINARY_VERSION; return { expected: installer(1) }; },
    },
    {
      name: 'edition',
      change: () => { publish({ bytes: installer(1), entry: { edition: undefined } }); return { expected: installer(1) }; },
    },
    {
      name: 'edition (prohibited)',
      change: () => {
        publish({ bytes: installer(1), entry: { edition: 'hosted' } });
        return { rejects: /must never be fetched from a public GitHub release/ };
      },
    },
    {
      name: 'trust',
      change: () => { publish({ bytes: installer(1), entry: { platformTrust: 'none' } }); return { expected: installer(1) }; },
    },
    {
      name: 'source URL',
      change: () => {
        // Accepted case-insensitively by the repository check, so the signed
        // record is identical: only the request half of the identity (asset
        // and manifest URLs, expected repository) differs.
        process.env.BINARY_GITHUB_REPOSITORY = 'LanternOps/Breeze';
        return { expected: installer(1) };
      },
    },
  ];

  it.each(changes)('a changed $name downloads and verifies afresh, or is refused', async ({ name, change }) => {
    // The unpinned release case needs no pin from the start.
    githubEnv(name === 'release (unpinned)' ? { BINARY_VERSION: undefined } : {});
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    const first = await fetchRegularMsi();
    expect(downloads()).toBe(1);

    const outcome = change();
    tick();
    if ('rejects' in outcome) {
      await expect(fetchRegularMsi()).rejects.toThrow(outcome.rejects);
      // Nothing old is served after the refusal either.
      await expect(fetchRegularMsi()).rejects.toThrow(outcome.rejects);
    } else {
      const next = await fetchRegularMsi();
      expect(next).toEqual(outcome.expected);
      expect(next).not.toBe(first);
      expect(downloads()).toBe(2);
    }
  });

  const failClosed: Array<{ name: string; change: () => void; rejects: RegExp }> = [
    {
      name: 'missing manifest key',
      change: () => { delete process.env.RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS; },
      rejects: /public key is required/,
    },
    {
      name: 'invalid signature',
      change: () => { publish({ bytes: installer(1), privateKey: otherKeys.privateKey }); },
      rejects: /signature/i,
    },
    {
      name: 'asset removed from the manifest',
      change: () => {
        publish({ bytes: installer(1), assets: [{ name: 'other.bin', sha256: 'a'.repeat(64), size: 1 }] });
      },
      rejects: /does not include breeze-agent\.msi/,
    },
    {
      name: 'duplicate entry',
      change: () => {
        const entry = {
          name: 'breeze-agent.msi',
          sha256: createHash('sha256').update(installer(1)).digest('hex'),
          size: SIZE,
          ...BASE_ENTRY,
        };
        publish({ bytes: installer(1), assets: [entry, entry] });
      },
      rejects: /duplicate entries/,
    },
    {
      name: 'oversized asset',
      change: () => { publish({ bytes: installer(1), entry: { size: 129 * 1024 * 1024 } }); },
      rejects: /outside the allowed range/,
    },
  ];

  it.each(failClosed)('fails closed on a $name, even with a verified copy held', async ({ change, rejects }) => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    change();
    tick();
    await expect(fetchRegularMsi()).rejects.toThrow(rejects);
    await expect(fetchRegularMsi()).rejects.toThrow(rejects);
    expect(downloads()).toBe(1);
  });

  it('replacement bytes with a wrong digest or length never enter the cache', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    // New signed identity, but the origin serves bytes that do not match it.
    publish({ bytes: installer(2), body: installer(3) });
    tick();
    await expect(fetchRegularMsi()).rejects.toThrow(/digest mismatch/);
    afterPause();
    upstream.msi = installer(2, SIZE - 1);
    await expect(fetchRegularMsi()).rejects.toThrow(/size mismatch/);
    afterPause();
    upstream.msi = Buffer.concat([installer(2), Buffer.from('x')]);
    await expect(fetchRegularMsi()).rejects.toThrow(/exceeded its signed size/);
    afterPause();

    // Once the origin serves the signed bytes they are accepted.
    upstream.msi = installer(2);
    await expect(fetchRegularMsi()).resolves.toEqual(installer(2));
  });

  it('accepted change: an unchanged manifest keeps serving the verified bytes when the GitHub body is replaced or missing', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    const first = await fetchRegularMsi();

    upstream.msi = installer(9);
    tick();
    await expect(fetchRegularMsi()).resolves.toBe(first);

    upstream.msi = null;
    tick();
    await expect(fetchRegularMsi()).resolves.toBe(first);

    // The bytes served are still the ones the signed digest covers.
    expect(createHash('sha256').update(first).digest('hex'))
      .toBe(createHash('sha256').update(installer(1)).digest('hex'));
    expect(downloads()).toBe(1);
  });

  it('passes one 20-second signal to the manifest, signature and body fetches of a refresh', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    startRegularMsiCacheWarmer();
    await fetchRegularMsi();
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(20_000);
    const firstSignal = timeoutSpy.mock.results[0]!.value as AbortSignal;
    const firstSignals = safeFetchMock.mock.calls.map(([, options]) => options?.signal);
    expect(firstSignals).toHaveLength(3);
    for (const signal of firstSignals) expect(signal).toBe(firstSignal);

    // A refresh that skips the body still runs under one signal of its own.
    safeFetchMock.mockClear();
    tick();
    await fetchRegularMsi();
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    const secondSignal = timeoutSpy.mock.results[1]!.value as AbortSignal;
    const secondSignals = safeFetchMock.mock.calls.map(([, options]) => options?.signal);
    expect(secondSignals).toHaveLength(2);
    for (const signal of secondSignals) expect(signal).toBe(secondSignal);
  });
});

describe('local MSI source is unchanged', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'breeze-msi-manifest-only-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function stage(bytes: Buffer, signedBytes = bytes) {
    const binaryDir = join(root, 'bin');
    mkdirSync(binaryDir, { recursive: true });
    writeFileSync(join(binaryDir, 'breeze-agent.msi'), bytes);
    publish({ bytes: signedBytes, entry: { edition: 'hosted' } });
    writeFileSync(join(root, 'release-artifact-manifest.json'), upstream.manifest);
    writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), upstream.signature);
    process.env.BINARY_SOURCE = 'local';
    process.env.BINARY_VERSION = '1.2.3';
    process.env.BINARY_EDITION = 'hosted';
    process.env.AGENT_BINARY_DIR = binaryDir;
    process.env.RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS = PUBLIC_KEY;
    delete process.env.S3_BUCKET;
  }

  it('rereads and rehashes the file every tick and detects a replaced file', async () => {
    stage(installer(1));
    startRegularMsiCacheWarmer();
    const first = await fetchRegularMsi();
    expect(first).toEqual(installer(1));

    // Every tick produces a fresh read, not the held copy.
    tick();
    const second = await fetchRegularMsi();
    expect(second).toEqual(installer(1));
    expect(second).not.toBe(first);

    // A same-size replacement under the same signed manifest is caught.
    writeFileSync(join(root, 'bin', 'breeze-agent.msi'), installer(7));
    tick();
    await expect(fetchRegularMsi()).rejects.toThrow(/digest mismatch/);
    expect(downloads()).toBe(0);
  });
});

describe('GitHub MSI refresh concurrency', () => {
  it('a request during a delayed manifest check joins the new refresh at once', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    publish({ bytes: installer(2) });
    const manifestGate = hold('manifest');
    tick();
    const during = track(fetchRegularMsi());
    await flush();
    // Not answered from the old copy while the manifest check is pending.
    expect(during.done).toBe(false);

    manifestGate.release();
    await until(() => during.done);
    expect(during.value).toEqual(installer(2));
  });

  it('a changed identity never serves the old bytes, during the replacement or after it fails', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    publish({ bytes: installer(2) });
    const bodyGate = hold('msi');
    tick();
    const during = track(fetchRegularMsi());
    await until(() => downloads() === 2);
    await flush();
    expect(during.done).toBe(false);

    bodyGate.release(new Response('unavailable', { status: 503 }));
    await until(() => during.done);
    expect(during.error).toBeInstanceOf(Error);

    // The old copy went with the failed refresh: even a manifest that names
    // the old identity again makes the next request download and verify.
    publish({ bytes: installer(1) });
    afterPause();
    const after = await fetchRegularMsi();
    expect(after).toEqual(installer(1));
    expect(downloads()).toBe(3);
  });

  it('a stalled refresh delays no later refresh, and its waiters never move onto later fetches', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const stalledBody = hold('msi');
    startRegularMsiCacheWarmer();
    const stalledWaiter = track(fetchRegularMsi());
    await until(() => downloads() === 1);

    tick();
    const second = await fetchRegularMsi();
    expect(second).toEqual(installer(1));
    tick();
    await expect(fetchRegularMsi()).resolves.toBe(second);
    expect(stalledWaiter.done).toBe(false);

    stalledBody.release(new Response('late failure', { status: 500 }));
    await until(() => stalledWaiter.done);
    // The waiter gets its own refresh's outcome, not a later refresh's bytes.
    expect(stalledWaiter.error).toBeInstanceOf(Error);
    // And the late failure evicted nothing.
    const callsBefore = fetchMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toBe(second);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('a late success cannot republish over a newer refresh', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const stalledBody = hold('msi');
    startRegularMsiCacheWarmer();
    const stalledWaiter = track(fetchRegularMsi());
    await until(() => downloads() === 1);

    publish({ bytes: installer(2) });
    tick();
    const newer = await fetchRegularMsi();
    expect(newer).toEqual(installer(2));

    // The stalled refresh now completes with the older release's bytes.
    upstream.msi = installer(1);
    stalledBody.release();
    await until(() => stalledWaiter.done);
    expect(stalledWaiter.value).toEqual(installer(1));

    // The next tick still compares against, and reuses, the newer copy.
    tick();
    await expect(fetchRegularMsi()).resolves.toBe(newer);
    expect(downloads()).toBe(2);
  });

  it('a late failure cannot evict a newer refresh', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    const stalledManifest = hold('manifest');
    tick();
    const stalled = track(fetchRegularMsi());
    await until(() => manifestFetches() === 2);
    tick();
    const newer = await fetchRegularMsi();

    stalledManifest.release(new Response('late failure', { status: 500 }));
    await until(() => stalled.done);
    expect(stalled.error).toBeInstanceOf(Error);

    const callsBefore = fetchMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toBe(newer);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('expiry is refresh start plus five minutes, even when the refresh completes late', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    const manifestGate = hold('manifest');
    tick();
    const start = Date.now();
    const pending = track(fetchRegularMsi());
    await until(() => manifestFetches() === 2);
    vi.setSystemTime(start + 10_000);
    manifestGate.release();
    await until(() => pending.done);
    expect(downloads()).toBe(1);

    vi.setSystemTime(start + TTL_MS - 1);
    await fetchRegularMsi();
    expect(manifestFetches()).toBe(2);

    vi.setSystemTime(start + TTL_MS);
    await fetchRegularMsi();
    expect(manifestFetches()).toBe(3);
  });

  it('after a failed refresh, requests fail at once with its error until the pause is over (#13959)', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    await fetchRegularMsi();

    const manifestGate = hold('manifest');
    tick();
    const failing = track(fetchRegularMsi());
    manifestGate.release(new Response('boom', { status: 500 }));
    await until(() => failing.done);
    expect(failing.error).toBeInstanceOf(Error);

    await expect(fetchRegularMsi()).rejects.toBe(failing.error);
    vi.setSystemTime(Date.now() + FETCH_BACKOFF_FIRST_MS - 1);
    await expect(fetchRegularMsi()).rejects.toBe(failing.error);
    expect(manifestFetches()).toBe(2);

    vi.setSystemTime(Date.now() + 1);
    await expect(fetchRegularMsi()).resolves.toEqual(installer(1));
    expect(manifestFetches()).toBe(3);
  });

  it('the warmer does not wait for the pause, and its success ends it (#13959)', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const manifestGate = hold('manifest');
    startRegularMsiCacheWarmer();
    const failing = track(fetchRegularMsi());
    manifestGate.release(new Response('boom', { status: 500 }));
    await until(() => failing.done);
    await expect(fetchRegularMsi()).rejects.toBe(failing.error);

    tick();
    await expect(fetchRegularMsi()).resolves.toEqual(installer(1));
  });

  it('holds no reference to the old buffer while a replacement downloads', async () => {
    v8.setFlagsFromString('--expose-gc');
    const forceGc = vm.runInNewContext('gc') as () => void;

    githubEnv();
    publish({ bytes: installer(1) });
    startRegularMsiCacheWarmer();
    // Only a WeakRef to the served buffer survives this scope.
    const oldRef = await (async () => new WeakRef(await fetchRegularMsi()))();
    expect(oldRef.deref()).toBeDefined();

    publish({ bytes: installer(2) });
    const bodyGate = hold('msi');
    tick();
    await until(() => downloads() === 2);
    await flush();
    forceGc();
    expect(oldRef.deref()).toBeUndefined();

    bodyGate.release();
    await expect(fetchRegularMsi()).resolves.toEqual(installer(2));
  });
});

describe('only a live, resolved copy is reused', () => {
  it('a refresh after the copy expired downloads again', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    // No warmer: requests alone drive refreshes, and only on expiry.
    const first = await fetchRegularMsi();
    vi.setSystemTime(Date.now() + TTL_MS);
    const second = await fetchRegularMsi();
    expect(second).toEqual(installer(1));
    expect(second).not.toBe(first);
    expect(downloads()).toBe(2);
  });
});

describe('fetchVerifiedGithubReleaseArtifact reuseVerifiedBody', () => {
  const args = () => ({
    assetName: 'breeze-agent.msi',
    assetUrl: 'https://example.invalid/download/v1.2.3/breeze-agent.msi',
    manifestUrl: 'https://example.invalid/download/v1.2.3/release-artifact-manifest.json',
    signatureUrl: 'https://example.invalid/download/v1.2.3/release-artifact-manifest.json.ed25519',
    maxAssetBytes: 1024 * 1024,
  });

  it('resolves with a body it verified earlier, without downloading', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const first = await fetchVerifiedGithubReleaseArtifact(args());
    const offered = vi.fn(() => first.buffer);
    const second = await fetchVerifiedGithubReleaseArtifact({ ...args(), reuseVerifiedBody: offered });
    expect(second.buffer).toBe(first.buffer);
    expect(second.verified).toEqual(first.verified);
    expect(offered).toHaveBeenCalledTimes(1);
    expect(downloads()).toBe(1);
    expect(manifestFetches()).toBe(2);
  });

  it('refuses a body it did not verify, even with the right bytes', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    await expect(
      fetchVerifiedGithubReleaseArtifact({ ...args(), reuseVerifiedBody: () => installer(1) }),
    ).rejects.toThrow(/was not verified against the signed record/);
    expect(downloads()).toBe(0);
  });

  it('refuses a body verified under a different digest', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const old = await fetchVerifiedGithubReleaseArtifact(args());
    publish({ bytes: installer(2) });
    await expect(
      fetchVerifiedGithubReleaseArtifact({ ...args(), reuseVerifiedBody: () => old.buffer }),
    ).rejects.toThrow(/was not verified against the signed record/);
  });

  it('is not consulted when the manifest pair fails verification', async () => {
    githubEnv();
    publish({ bytes: installer(1), privateKey: otherKeys.privateKey });
    const offered = vi.fn(() => null);
    await expect(
      fetchVerifiedGithubReleaseArtifact({ ...args(), reuseVerifiedBody: offered }),
    ).rejects.toThrow(/signature/i);
    expect(offered).not.toHaveBeenCalled();
  });
});

describe('the shared MSI buffer is only read by its consumers', () => {
  it('building an installer zip and sending the MSI as a response body leave its bytes unchanged', async () => {
    githubEnv();
    publish({ bytes: installer(1) });
    const shared = await fetchRegularMsi();
    const before = Buffer.from(shared);

    await buildWindowsInstallerZip(shared, {
      serverUrl: 'https://example.invalid',
      enrollmentKey: 'a'.repeat(64),
      enrollmentSecret: '',
      siteId: '00000000-0000-0000-0000-000000000000',
    });
    // serveWindowsBootstrapMsi hands the buffer to c.body, i.e. a Response body.
    await new Response(shared as unknown as ArrayBuffer).arrayBuffer();

    expect(shared.equals(before)).toBe(true);
    await expect(fetchRegularMsi()).resolves.toBe(shared);
  });
});
