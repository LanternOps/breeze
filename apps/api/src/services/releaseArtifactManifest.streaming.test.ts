import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

// #13938: a release artifact (up to 256 MiB) used to be buffered whole and then
// SHA-256 hashed in ONE synchronous call, blocking the event loop for hundreds
// of milliseconds per fetch. These tests pin the streamed replacement: the
// digest is built chunk by chunk as the body arrives, never in one MSI-sized
// step, and the verification it feeds is exactly as strict as before.
const { safeFetchFollowingRedirectsMock, hashLog } = vi.hoisted(() => ({
  safeFetchFollowingRedirectsMock: vi.fn(),
  hashLog: {
    /** Advanced by a setImmediate loop the test runs alongside the fetch. */
    tick: 0,
    /** One record per sha256 `update` call: its input size and the tick it ran in. */
    updates: [] as { bytes: number; tick: number }[],
    sha256Hashes: 0,
  },
}));

vi.mock("./urlSafety", () => ({
  safeFetchFollowingRedirects: safeFetchFollowingRedirectsMock,
}));

// Wrap createHash so every sha256 `update` is recorded. Everything else in
// node:crypto (Ed25519 verify, key parsing) is the real implementation.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const createHash = ((algorithm: string, options?: unknown) => {
    const hash = actual.createHash(algorithm, options as never);
    if (algorithm !== "sha256") return hash;
    hashLog.sha256Hashes += 1;
    const update = hash.update.bind(hash) as (...args: unknown[]) => unknown;
    (hash as unknown as { update: unknown }).update = (data: { length: number }, ...rest: unknown[]) => {
      hashLog.updates.push({ bytes: data.length, tick: hashLog.tick });
      update(data, ...rest);
      return hash;
    };
    return hash;
  }) as typeof actual.createHash;
  return { ...actual, createHash, default: { ...actual, createHash } };
});

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  fetchVerifiedGithubReleaseArtifact,
  isSameVerifiedReleaseArtifact,
  readHashedArtifactBytes,
  verifyHashedReleaseArtifact,
  verifyReleaseArtifactBuffer,
  type VerifiedReleaseArtifact,
} from "./releaseArtifactManifest";

const ASSET_NAME = "breeze-agent.msi";
const ASSET_URL = "https://example.com/breeze-agent.msi";
const MANIFEST_URL = "https://example.com/release-artifact-manifest.json";
const SIGNATURE_URL = "https://example.com/release-artifact-manifest.json.ed25519";

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function signedManifestFor(sha: string, size: number) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      repository: "lanternops/breeze",
      release: "v1.2.3",
      assets: [
        { name: ASSET_NAME, sha256: sha, size, platformTrust: "windows-authenticode-required" },
      ],
    }),
  );
  return {
    manifest,
    signature: Buffer.from(sign(null, manifest, privateKey).toString("base64")),
    publicKey: publicDer.subarray(publicDer.length - 32).toString("base64"),
  };
}

/**
 * A body delivered the way a socket delivers it: one chunk per macrotask, so
 * the event loop runs between chunks. `failAfter` errors the stream part way.
 */
function chunkedBody(chunks: Buffer[], opts: { failAfter?: number } = {}): ReadableStream<Uint8Array> {
  let index = 0;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
    pull(controller) {
      return new Promise<void>((resolve) => {
        setImmediate(() => {
          if (cancelled) {
            // The reader walked away (overrun): nothing more to deliver.
          } else if (opts.failAfter !== undefined && index === opts.failAfter) {
            controller.error(new Error("response closed before the body was complete"));
          } else if (index >= chunks.length) {
            controller.close();
          } else {
            controller.enqueue(new Uint8Array(chunks[index++]!));
          }
          resolve();
        });
      });
    },
  });
}

function serve(args: {
  signed: { manifest: Buffer; signature: Buffer; publicKey: string };
  body: () => ReadableStream<Uint8Array>;
}) {
  process.env.RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS = args.signed.publicKey;
  safeFetchFollowingRedirectsMock.mockImplementation(async (url: string) => {
    if (url === SIGNATURE_URL) return new Response(new Uint8Array(args.signed.signature));
    if (url === MANIFEST_URL) return new Response(new Uint8Array(args.signed.manifest));
    if (url === ASSET_URL) return new Response(args.body());
    return new Response("not found", { status: 404 });
  });
}

function fetchAsset(maxAssetBytes = 128 * 1024 * 1024) {
  return fetchVerifiedGithubReleaseArtifact({
    assetName: ASSET_NAME,
    assetUrl: ASSET_URL,
    manifestUrl: MANIFEST_URL,
    signatureUrl: SIGNATURE_URL,
    expectedRepository: "lanternops/breeze",
    expectedRelease: "v1.2.3",
    maxAssetBytes,
  });
}

function makeChunks(count: number, chunkBytes: number): Buffer[] {
  return Array.from({ length: count }, (_, i) => Buffer.alloc(chunkBytes, i % 251));
}

describe("fetchVerifiedGithubReleaseArtifact: streamed digest (#13938)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    safeFetchFollowingRedirectsMock.mockReset();
    hashLog.tick = 0;
    hashLog.updates.length = 0;
    hashLog.sha256Hashes = 0;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("the streamed digest equals the one-shot digest of a multi-chunk body", async () => {
    const chunks = makeChunks(37, 3001);
    const whole = Buffer.concat(chunks);
    const expected = sha256(whole);
    serve({ signed: signedManifestFor(expected, whole.length), body: () => chunkedBody(chunks) });
    hashLog.updates.length = 0;
    hashLog.sha256Hashes = 0;

    const result = await fetchAsset();

    expect(result.verified.sha256).toBe(expected);
    expect(result.verified.size).toBe(whole.length);
    expect(result.buffer.equals(whole)).toBe(true);
    // One digest, built from one update per chunk.
    expect(hashLog.sha256Hashes).toBe(1);
    expect(hashLog.updates).toHaveLength(chunks.length);
  });

  it("rejects a body shorter than the signed size (truncated stream)", async () => {
    const chunks = makeChunks(8, 1024);
    const whole = Buffer.concat(chunks);
    serve({
      signed: signedManifestFor(sha256(whole), whole.length),
      body: () => chunkedBody(chunks.slice(0, 5)),
    });

    await expect(fetchAsset()).rejects.toThrow(/size mismatch.*expected 8192, got 5120/);
  });

  it("rejects a body whose stream fails part way", async () => {
    const chunks = makeChunks(8, 1024);
    const whole = Buffer.concat(chunks);
    serve({
      signed: signedManifestFor(sha256(whole), whole.length),
      body: () => chunkedBody(chunks, { failAfter: 3 }),
    });

    await expect(fetchAsset()).rejects.toThrow(/closed before the body was complete/);
  });

  it("rejects a body longer than the signed size", async () => {
    const chunks = makeChunks(8, 1024);
    const signedPart = Buffer.concat(chunks.slice(0, 6));
    serve({
      signed: signedManifestFor(sha256(signedPart), signedPart.length),
      body: () => chunkedBody(chunks),
    });

    await expect(fetchAsset()).rejects.toThrow(/exceeded its signed size/);
  });

  it("rejects same-size bytes whose digest differs from the signed entry", async () => {
    const chunks = makeChunks(8, 1024);
    const whole = Buffer.concat(chunks);
    const tampered = makeChunks(8, 1024).map((c, i) => (i === 7 ? Buffer.alloc(1024, 0xee) : c));
    serve({ signed: signedManifestFor(sha256(whole), whole.length), body: () => chunkedBody(tampered) });

    await expect(fetchAsset()).rejects.toThrow(/digest mismatch/);
  });

  it("a 64 MiB body is hashed in chunk-sized steps interleaved with the event loop", async () => {
    const chunkBytes = 64 * 1024;
    const chunks = makeChunks(1024, chunkBytes);
    const whole = Buffer.concat(chunks);
    const expected = sha256(whole);
    serve({ signed: signedManifestFor(expected, whole.length), body: () => chunkedBody(chunks) });
    hashLog.updates.length = 0;
    hashLog.sha256Hashes = 0;

    // A setImmediate loop that counts event-loop turns while the fetch runs.
    let running = true;
    const spin = () => {
      if (!running) return;
      hashLog.tick += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
    try {
      const result = await fetchAsset();
      expect(result.verified.sha256).toBe(expected);
    } finally {
      running = false;
    }
    expect(hashLog.sha256Hashes).toBe(1);

    // No single synchronous hash step is MSI-sized: each update is one chunk.
    const largest = Math.max(...hashLog.updates.map((u) => u.bytes));
    expect(largest).toBeLessThanOrEqual(chunkBytes);
    // And the updates are spread across event-loop turns rather than run
    // back to back in one: the setImmediate counter advanced during the hash.
    const distinctTicks = new Set(hashLog.updates.map((u) => u.tick)).size;
    expect(distinctTicks).toBeGreaterThan(chunks.length / 2);
  }, 60_000);
});

describe("verifyHashedReleaseArtifact: only reader-produced digests are accepted (#13938)", () => {
  const originalEnv = process.env;
  afterEach(() => {
    process.env = originalEnv;
  });

  async function* chunksOf(buffer: Buffer) {
    for (let i = 0; i < buffer.length; i += 1000) yield buffer.subarray(i, i + 1000);
  }

  it("accepts bytes hashed by readHashedArtifactBytes and verifies them", async () => {
    const bytes = Buffer.alloc(4500, 3);
    const signed = signedManifestFor(sha256(bytes), bytes.length);
    process.env = { ...originalEnv, RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: signed.publicKey };
    const asset = await readHashedArtifactBytes(chunksOf(bytes), bytes.length, ASSET_NAME);

    await expect(
      verifyHashedReleaseArtifact({
        assetName: ASSET_NAME,
        asset,
        manifestBytes: signed.manifest,
        signatureBytes: signed.signature,
      }),
    ).resolves.toMatchObject({ sha256: sha256(bytes), size: bytes.length });
  });

  it.each([
    ["a hand-built object claiming the signed digest", (real: { buffer: Buffer; sha256: string }, forged: Buffer) => ({ buffer: forged, sha256: real.sha256 })],
    ["a spread copy of a real result with its buffer swapped", (real: { buffer: Buffer; sha256: string }, forged: Buffer) => ({ ...real, buffer: forged })],
  ])("refuses %s", async (_label, forge) => {
    const bytes = Buffer.alloc(4500, 3);
    const forged = Buffer.alloc(4500, 4);
    const signed = signedManifestFor(sha256(bytes), bytes.length);
    process.env = { ...originalEnv, RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: signed.publicKey };
    const real = await readHashedArtifactBytes(chunksOf(bytes), bytes.length, ASSET_NAME);

    await expect(
      verifyHashedReleaseArtifact({
        assetName: ASSET_NAME,
        asset: forge(real, forged),
        manifestBytes: signed.manifest,
        signatureBytes: signed.signature,
      }),
    ).rejects.toThrow(/was not hashed by readHashedArtifactBytes/);
  });

  it("a reader result is frozen: its digest and buffer cannot be reassigned", async () => {
    const bytes = Buffer.alloc(10, 1);
    const real = await readHashedArtifactBytes(chunksOf(bytes), bytes.length, ASSET_NAME);
    expect(Object.isFrozen(real)).toBe(true);
  });
});

describe("isSameVerifiedReleaseArtifact (#13938)", () => {
  const base: VerifiedReleaseArtifact = {
    assetName: ASSET_NAME,
    sha256: "a".repeat(64),
    size: 10,
    release: "v1.2.3",
    repository: "lanternops/breeze",
    platformTrust: "windows-authenticode-required",
    intendedUse: null,
    edition: "self-host",
    signingIdentity: null,
    signingTeamId: null,
    minOs: null,
  };

  it("is true for equal records, whatever their key order", () => {
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as VerifiedReleaseArtifact;
    expect(isSameVerifiedReleaseArtifact(base, { ...base })).toBe(true);
    expect(isSameVerifiedReleaseArtifact(base, reordered)).toBe(true);
  });

  it.each([
    ["sha256", "b".repeat(64)],
    ["size", 11],
    ["release", "v1.2.4"],
    ["repository", "someone/else"],
    ["platformTrust", "none"],
    ["intendedUse", "signing-input"],
    ["edition", "hosted"],
    ["signingIdentity", "Developer ID Installer: Someone"],
    ["signingTeamId", "ABCDEFGHIJ"],
    ["minOs", "13.0"],
    ["assetName", "breeze-agent-other.msi"],
  ])("is false when only %s differs (same digest otherwise)", (field, value) => {
    expect(isSameVerifiedReleaseArtifact(base, { ...base, [field]: value })).toBe(false);
  });

  it("is false when one side carries a field the other lacks", () => {
    const extra = { ...base, futureField: "x" } as unknown as VerifiedReleaseArtifact;
    expect(isSameVerifiedReleaseArtifact(base, extra)).toBe(false);
    expect(isSameVerifiedReleaseArtifact(extra, base)).toBe(false);
  });
});

describe("verifyReleaseArtifactBuffer: no hashing before the cheap refusals (#13938 review)", () => {
  const originalEnv = process.env;
  afterEach(() => {
    process.env = originalEnv;
  });

  it("refuses a bad signature or a wrong size without hashing the buffer", async () => {
    const bytes = Buffer.alloc(1024 * 1024, 7);
    const signed = signedManifestFor(sha256(bytes), bytes.length);
    process.env = { ...originalEnv, RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: signed.publicKey };
    hashLog.sha256Hashes = 0;

    await expect(
      verifyReleaseArtifactBuffer({
        assetName: ASSET_NAME,
        assetBuffer: bytes,
        manifestBytes: signed.manifest,
        signatureBytes: Buffer.from(Buffer.alloc(64, 1).toString("base64")),
      }),
    ).rejects.toThrow();
    await expect(
      verifyReleaseArtifactBuffer({
        assetName: ASSET_NAME,
        assetBuffer: bytes.subarray(1),
        manifestBytes: signed.manifest,
        signatureBytes: signed.signature,
      }),
    ).rejects.toThrow(/size mismatch/);
    expect(hashLog.sha256Hashes).toBe(0);

    await expect(
      verifyReleaseArtifactBuffer({
        assetName: ASSET_NAME,
        assetBuffer: bytes,
        manifestBytes: signed.manifest,
        signatureBytes: signed.signature,
      }),
    ).resolves.toMatchObject({ sha256: sha256(bytes) });
  });
});

describe("readHashedArtifactBytes: memory is reserved only once bytes arrive (#13938 review)", () => {
  it("does not allocate the signed size for a body that has delivered nothing", async () => {
    const allocs = vi.spyOn(Buffer, "allocUnsafe");
    let deliver!: () => void;
    const gate = new Promise<void>((resolve) => { deliver = resolve; });
    async function* stalled() {
      await gate;
      yield Buffer.alloc(16, 1);
    }
    try {
      const reading = readHashedArtifactBytes(stalled(), 16, ASSET_NAME);
      await new Promise((r) => setImmediate(r));
      expect(allocs.mock.calls.some(([size]) => size === 16)).toBe(false);
      deliver();
      await expect(reading).resolves.toMatchObject({ buffer: Buffer.alloc(16, 1) });
    } finally {
      allocs.mockRestore();
    }
  });
});
