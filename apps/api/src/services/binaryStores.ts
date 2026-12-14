import { resolve } from 'node:path';

/**
 * The staged binaries directories of a BINARY_SOURCE=local deployment, and the
 * S3 prefix each one is mirrored to — the single source of truth for both
 * sides of the local-mode S3 offload (#7515):
 *
 *   - syncBinaries() uploads every file of every store to `<prefix>/<file>`
 *     (see s3SyncTargets), and
 *   - every download path that reads a staged file from S3 derives its key
 *     with binaryS3Key(store, file) from the store the file lives in.
 *
 * A file's S3 key is therefore a function of the directory it is staged in,
 * never of the component it belongs to. The watchdog, backup, user-helper and
 * recovery-iso binaries all ship in the agent dir, so they live under `agent/`.
 * (Before #7515 their routes read `watchdog/`, `backup/`, `user-helper/` and
 * `recovery-iso/`, which sync never wrote: every download missed S3 and
 * streamed through the API process from disk, and hand-copied objects under
 * those prefixes went stale on the next deploy — the #7516 checksum loop.)
 *
 * Each file is also kept at `<prefix>/versions/<version>/<file>` (#12843, see
 * binaryVersionedS3Key), so a release that is still promoted after a deploy
 * replaced the volume stays downloadable for a `?version=` pin.
 *
 * Never hard-code an S3 prefix at a call site; add a store here instead.
 */
export type BinaryStore = 'agent' | 'viewer' | 'helper';

/**
 * Where a self-hoster is told how to stage release-artifact-manifest.json and
 * its .ed25519 signature at the binaries volume root. The binaries image cannot
 * carry the pair (the signed manifest names that image's own digest, #11870),
 * so every "pair is missing" message points here.
 */
export const RELEASE_MANIFEST_PAIR_DOCS_URL =
  'https://docs.breezermm.com/deploy/binaries/#release-manifest-pair';

interface BinaryStoreDef {
  /**
   * Reads the directory env var. A literal `process.env.X` (not an indexed
   * read) so the env inventory (system/connections/envInventory) can see it.
   */
  configured: () => string | undefined;
  /** Used when the env var is unset: a path, or another store's directory. */
  fallback: string | { store: BinaryStore };
  s3Prefix: string;
}

// Order matters: when two stores resolve to the same directory, the earlier
// one owns it (see resolveStore). An unset HELPER_BINARY_DIR means "the agent
// dir" — wherever AGENT_BINARY_DIR points, not a cwd-relative ./agent/bin.
const STORES: Record<BinaryStore, BinaryStoreDef> = {
  agent: { configured: () => process.env.AGENT_BINARY_DIR, fallback: './agent/bin', s3Prefix: 'agent' },
  viewer: { configured: () => process.env.VIEWER_BINARY_DIR, fallback: './viewer/bin', s3Prefix: 'viewer' },
  helper: { configured: () => process.env.HELPER_BINARY_DIR, fallback: { store: 'agent' }, s3Prefix: 'helper' },
};

const STORE_ORDER = Object.keys(STORES) as BinaryStore[];

/** Absolute directory a store's files are staged in (env-resolved per call). */
export function binaryStoreDir(store: BinaryStore): string {
  const def = STORES[store];
  const configured = def.configured();
  if (configured) return resolve(configured);
  return typeof def.fallback === 'string' ? resolve(def.fallback) : binaryStoreDir(def.fallback.store);
}

/**
 * The store that owns `store`'s directory: itself, unless an earlier store
 * resolves to the same path (e.g. HELPER_BINARY_DIR unset or pointed at the
 * agent dir). A directory is synced once, under its owner's prefix, so the
 * readers of every store sharing it must use that prefix too.
 */
function resolveStore(store: BinaryStore): BinaryStore {
  const dir = binaryStoreDir(store);
  return STORE_ORDER.find((candidate) => binaryStoreDir(candidate) === dir) ?? store;
}

/** S3 key a staged file is mirrored to by syncBinaries(). */
export function binaryS3Key(store: BinaryStore, filename: string): string {
  return `${STORES[resolveStore(store)].s3Prefix}/${filename}`;
}

// A release version as the binaries VERSION file and agent_versions carry it:
// MAJOR.MINOR.PATCH, an optional leading "v", optional prerelease/build tags.
// Prerelease/build identifiers are dot-separated alphanumerics (hyphens
// allowed), so no "/" and no ".." can ever reach an object key.
const RELEASE_VERSION_RE =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * Whether `version` is a release version a kept copy can be filed under. False
 * for the "unknown" sentinel binarySync registers when the volume has no
 * VERSION file, for "latest", and for anything that is not a plain release
 * version (agent_versions.version has no format constraint).
 */
export function isRetainableReleaseVersion(version: string): boolean {
  return RELEASE_VERSION_RE.test(version);
}

/** Whether two version strings name the same release ("v1.2.3" and "1.2.3" do). */
export function isSameRelease(a: string, b: string): boolean {
  return a.replace(/^v/, '') === b.replace(/^v/, '');
}

/**
 * S3 key of the kept copy of a staged file for one release (#12843).
 *
 * A deploy overwrites the binaries volume in place, so `binaryS3Key` always
 * names the newest build. syncBinaries() ALSO mirrors every file to
 * `<prefix>/versions/<version>/<file>`, which no later deploy overwrites, so a
 * release that is still promoted (AGENT_AUTO_PROMOTE=false, before the
 * promote) can still be served when a caller pins it with `?version=`.
 *
 * Throws on a version that fails isRetainableReleaseVersion: callers check
 * first, and a key must never be built from an unchecked string.
 */
export function binaryVersionedS3Key(store: BinaryStore, version: string, filename: string): string {
  return `${versionedS3Prefix(STORES[resolveStore(store)].s3Prefix, version)}/${filename}`;
}

/** The S3 prefix that holds the kept copies of one release for a sync target. */
export function versionedS3Prefix(s3Prefix: string, version: string): string {
  if (!isRetainableReleaseVersion(version)) {
    throw new Error(`Refusing to build a versioned binary key for non-release version ${JSON.stringify(version)}`);
  }
  return `${s3Prefix}/versions/${version}`;
}

/** The distinct (directory, prefix) pairs syncBinaries() mirrors to S3. */
export function s3SyncTargets(): Array<{ store: BinaryStore; dir: string; s3Prefix: string }> {
  return STORE_ORDER.filter((store) => resolveStore(store) === store).map((store) => ({
    store,
    dir: binaryStoreDir(store),
    s3Prefix: STORES[store].s3Prefix,
  }));
}
