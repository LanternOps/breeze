import { readFile, readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { eq, and, inArray, sql } from "drizzle-orm";
import { db, withSystemDbAccessContext } from "../db";
import { agentVersions } from "../db/schema";
import { isReadOnlyProbeResult, isReadOnlySqlError, TRANSACTION_READ_ONLY_PROBE_SQL } from "../db/readOnlyDatabase";
import { isS3Configured, syncDirectory } from "./s3Storage";
import {
  binaryStoreDir,
  isRetainableReleaseVersion,
  RELEASE_MANIFEST_PAIR_DOCS_URL,
  s3SyncTargets,
  versionedS3Prefix,
} from "./binaryStores";
import {
  getBinarySource,
  getAgentAutoPromote,
  getBinariesVersion,
  getGithubReleaseVersion,
  getPairedBinariesVersion,
} from "./binarySource";
import { getBinaryEdition } from "./binaryEdition";
import { DECLARED_MACOS_FLOOR } from "./agentOsFloor";
import {
  MAX_MANIFEST_BYTES,
  isReleaseArtifactManifestVerificationConfigured,
  ReleaseAssetNotDistributableError,
  darwinMinOsRequired,
  ReleaseManifestAssetAbsentError,
  ReleaseManifestAssetLookupError,
  ReleaseManifestMinOsMissingError,
  ReleaseManifestSignatureError,
  verifyReleaseArtifactManifestAsset,
  verifyReleaseArtifactManifestIdentity,
  verifyReleaseArtifactManifestIntegrity,
} from "./releaseArtifactManifest";
import { EDITION_SELF_HOST, assertGithubFetchableEdition } from "./releaseAssetTrust";
import { HELPER_TARGETS } from "./helperInstallerAssets";
import { ensureActiveSigningKey, signManifest } from "./manifestSigning";
import {
  getReleaseSourceApiBase,
  getReleaseSourceRepository,
  isOfficialReleaseSource,
} from "./releaseSource";
import { captureException } from "./sentry";
import {
  ResponseDeadlineError,
  ResponseHeadersTimeoutError,
  ResponseTooLargeError,
  SsrfBlockedError,
  safeFetchFollowingRedirects,
} from "./urlSafety";

// Byte ceilings for every outbound response this module buffers (#4262).
//
// The bare `fetch` these replaced had NO ceiling at all: whatever the remote
// sent was buffered whole. `safeFetch`'s `maxBytes` is a STREAMING ceiling —
// the socket is destroyed on overrun and ResponseTooLargeError is thrown, so a
// truncated body is never handed onward to signature verification.
//
// Sized to be unreachable by any legitimate response rather than tight: this
// runs on the boot path, and a ceiling that a real release could trip would
// turn a security control into an availability bug.

/**
 * The manifest + signature ceiling. IMPORTED rather than redeclared: this module
 * fetches the same two artifacts as releaseArtifactManifest.ts, and a local copy
 * would let the two paths silently drift to different limits for one file.
 */
const MAX_RELEASE_MANIFEST_BYTES = MAX_MANIFEST_BYTES;
/** checksums.txt is one ~100-byte line per asset. */
const MAX_CHECKSUMS_BYTES = 1024 * 1024;
/** A GitHub release JSON: asset list + release notes (GitHub caps body ~125KB). */
const MAX_RELEASE_API_JSON_BYTES = 8 * 1024 * 1024;

// `safeFetch` once applied NO timeout unless asked, and the bare `fetch` these
// replaced had none either. It now bounds every call overall by default
// (#12788); this constant is the separate inactivity timeout. A time limit
// matters more here than at most call sites: every one of these runs inside a
// held DB access context (see the note on assertOutsideHeldDbContext below), so
// a hung socket to GitHub pins a pooled Postgres connection idle-in-transaction
// for as long as it hangs. A ceiling on bytes without a ceiling on time only
// closes half of that.
const RELEASE_FETCH_TIMEOUT_MS = 30_000;

// #1105 tripwire — this module's fetches no longer run inside a held DB
// access context (fixed by #6098; was #4262's deferred follow-up).
//
// `safeFetch` calls `assertOutsideHeldDbContext`. Previously, both call sites
// in this module ran INSIDE a held DB access context:
//   - boot: index.ts wrapped syncBinaries() in runWithSystemDbAccess
//     → withSystemDbAccessContext → withDbAccessContext (a real transaction),
//     holding a pooled connection idle-in-transaction for the whole boot-time
//     network phase (verified: 2.7s hold, tripwire fired x10 — #6098);
//   - route: POST /agent-versions/sync-github took the withDbAccessContext
//     branch in middleware/auth.ts (same hazard, one request at a time).
//
// The fix does NOT wrap these fetches in runOutsideDbContext — that would only
// swap the AsyncLocalStorage `db` pointer; the caller's `baseDb.transaction()`
// promise is still awaiting this function's return, so the pooled connection
// stays pinned idle-in-transaction regardless. Instead:
//   - every DB access this module makes (the four `db.transaction` writes and
//     the one `db.select` read) opens its OWN short `withSystemDbAccessContext`
//     around just that access, so this module never NEEDS an ambient context;
//   - the boot call site (index.ts) no longer wraps `syncBinaries()` in any
//     context at all;
//   - `POST /agent-versions/sync-github` is registered in
//     `SELF_MANAGED_DB_CONTEXT_ROUTES` so `authMiddleware` doesn't open one
//     either.
// CAUTION for the next caller: `withSystemDbAccessContext` reuses whatever
// ambient context is ALREADY open rather than nesting (`withDbAccessContext`
// early-returns on any live store — it does not check the store is
// system-scoped). So a future caller that wraps one of these functions in its
// OWN context — even a narrower one — makes the write silently run at that
// caller's scope instead of escalating to system, and re-pins a pooled
// connection across the network round-trip, reintroducing the #6098 hazard
// this file fixes. Neither live caller does this today (both boot and
// POST /agent-versions/sync-github are contextless), but don't add one that
// does; see persistAuditLog's `runOutsideDbContext` pairing in
// services/auditService.ts for the pattern that actually forces escalation.

/**
 * Render an outbound-fetch failure for an operator.
 *
 * `SsrfBlockedError.message` names the refused HOST but not what it resolved
 * to: the DNS cases read `all resolved IPs for <host> are private/loopback/…`,
 * and the address list itself lives only on `.resolvedIps`. So a plain
 * `err.message` rendering tells an operator the guard fired while withholding
 * the fact they need to act on it.
 *
 * Worth distinguishing from "GitHub returned 503" for a second reason: on this
 * path a refusal means something resolved `api.github.com` or
 * `objects.githubusercontent.com` to an internal address, which is a
 * DNS-hijack/poisoned-resolver signal rather than a routine network fault.
 */
function describeFetchFailure(err: unknown): string {
  if (err instanceof SsrfBlockedError) {
    return (
      `BLOCKED BY SSRF GUARD: ${err.message} ` +
      `(host=${err.hostname ?? "?"}, resolved=${err.resolvedIps?.join(", ") ?? "n/a"}). ` +
      `The release host resolved to a private, loopback or link-local address — check DNS and egress on this host.`
    );
  }
  if (err instanceof ResponseTooLargeError) {
    return `release host returned a body over the ${err.maxBytes}-byte ceiling`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Call-site literals for the `release_sync_context` tag — closed set. */
type ReleaseSyncContext =
  | "stale-volume-fallback"
  | "no-local-binaries-fallback"
  | "ensure-current-version-registered";

/**
 * Report a guard refusal to Sentry.
 *
 * The three catch sites below deliberately DO NOT fail closed — a transient
 * resolver blip must not take boot down — so without this a refusal would be a
 * console line and nothing else. There is no console→Sentry integration in
 * `services/sentry.ts`, so `console.error` alone does not reach alerting; the
 * pre-existing comments claiming otherwise were wrong and are corrected below.
 *
 * The tags are the whole payload, not decoration: `scrubEvent` deletes
 * `message` from every outbound event, so an event whose discriminator is not
 * an ALLOWLISTED tag does not exist as far as triage is concerned. Both names
 * here are registered in `ALLOWED_TAG_NAMES` (services/sentry.ts) and asserted
 * end-to-end through both gates in `sentry.test.ts`. Values are derived from
 * the error CLASS and a hardcoded literal — never from the message, which
 * interpolates the refused hostname.
 */
function reportIfGuardRefusal(err: unknown, context: ReleaseSyncContext): void {
  const reason = err instanceof SsrfBlockedError
    ? "ssrf-blocked"
    : err instanceof ResponseTooLargeError
      ? "response-too-large"
      : null;
  if (!reason) return;
  captureException(err, undefined, {
    release_sync_failure_reason: reason,
    release_sync_context: context,
  });
}

const GH_PLATFORM_MAP: Record<string, string> = {
  linux: "linux",
  darwin: "macos",
  windows: "windows",
};

// BINARY_EDITION=hosted fail-closed (BYO signing edition follow-up): a
// hosted deployment must never silently fall back to the public GitHub
// release when its local binaries volume is missing or stale — that release
// now carries the self-host edition, which is not what a hosted deployment
// is supposed to serve. Throwing here is deliberate: syncBinaries()'s only
// caller (index.ts startup) treats a thrown error as fatal when
// BINARY_SOURCE=local, so this turns a would-be silent substitution into a
// boot failure an operator has to notice and fix.
function assertLocalGithubFallbackAllowed(context: string): void {
  if (getBinaryEdition() === "hosted") {
    throw new Error(
      `[binarySync] BINARY_EDITION=hosted refuses to fall back to the public GitHub release (${context}). Fix the local binaries volume instead.`,
    );
  }
}

/**
 * A server-only release rebuilds only the server images and ships no agent
 * binaries; its signed manifest names the full release it carries them from
 * (binariesRelease). Syncing one BY NAME (a pinned boot version, the safety
 * net, or `POST /agent-versions/sync-github?version=`) is refused with this
 * error rather than registering nothing and reporting success. The unpinned
 * `/releases/latest` path follows binariesRelease instead (one hop).
 */
export class ServerOnlyReleaseError extends Error {
  readonly release: string;
  readonly binariesRelease: string;

  constructor(release: string, binariesRelease: string) {
    super(
      `${release} is a server-only release; its agent binaries are in ${binariesRelease}. ` +
        `Pin BINARY_VERSION to ${binariesRelease}, or run a server image paired with ${binariesRelease}.`,
    );
    this.name = "ServerOnlyReleaseError";
    this.release = release;
    this.binariesRelease = binariesRelease;
  }
}

const AGENT_TARGETS = [
  { goos: "linux", goarch: "amd64" },
  { goos: "linux", goarch: "arm64" },
  { goos: "darwin", goarch: "amd64" },
  { goos: "darwin", goarch: "arm64" },
  { goos: "windows", goarch: "amd64" },
] as const;

// HELPER_TARGETS (Breeze Assist installers) lives in ./helperInstallerAssets
// so the download-time manifest check in routes/agentVersions.ts resolves the
// same installer names without importing this module (#11298).

// Issue #816: breeze-user-helper is the GUI-subsystem Windows sibling of
// breeze-agent that the sessionbroker spawns into interactive user sessions.
// It's signed by the same Azure Trusted Signing pipeline as the agent and
// shipped as its own GitHub release asset so the agent's in-place auto-upgrade
// (heartbeat.doUpgrade) can fetch it as a separate component. Windows-only.
const USER_HELPER_TARGETS = [
  {
    goos: "windows",
    goarch: "amd64",
    assetName: "breeze-user-helper-windows-amd64.exe",
  },
] as const;

// breeze-watchdog is the supervisor sibling of breeze-agent, shipped as its own
// per-arch GitHub release asset on every platform. It was historically only
// placed by the full installer, so once an agent auto-upgraded its watchdog
// stayed frozen at install-time version (the agent's in-place upgrade never
// touched it, and the watchdog component was never registered here). Registering
// it lets the server drive watchdog upgrades (heartbeat.ts watchdogUpgradeTo)
// and lets the agent's handleWatchdogUpgrade self-heal fetch the matching binary.
// Same asset-name shape as the agent: breeze-watchdog-{goos}-{goarch}[.exe].
const WATCHDOG_TARGETS = AGENT_TARGETS;

// breeze-backup is the standalone backup-job runner sibling of breeze-agent,
// built+signed+published per-arch on every platform the agent itself targets
// (same AGENT_TARGETS matrix). It ships as its own release asset
// (breeze-backup-{goos}-{goarch}[.exe]) so the install.sh flow and the local
// (BINARY_SOURCE=local) binary scan can fetch/register it independently of the
// agent binary — mirrors WATCHDOG_TARGETS exactly.
const BACKUP_TARGETS = AGENT_TARGETS;

interface BinaryInfo {
  filename: string;
  filePath: string;
  platform: string;
  architecture: string;
  checksum: string;
  fileSize: bigint;
}

type GitHubReleaseAsset = {
  name: string;
  browser_download_url: string;
  size: number;
};

type TrustedReleaseManifest = {
  manifest: string;
  manifestBytes: Buffer;
  signature: string;
  signatureBytes: Buffer;
};

const PLATFORM_MAP: Record<string, string> = {
  linux: "linux",
  darwin: "macos",
  windows: "windows",
};

function parseBinaryFilename(
  filename: string,
  component = "agent",
): { platform: string; architecture: string } | null {
  // Expected format: breeze-{component}-{os}-{arch}[.exe]
  const match = filename.match(
    new RegExp(
      `^breeze-${component}-(linux|darwin|windows)-(amd64|arm64)(\\.exe)?$`,
    ),
  );
  if (!match) return null;
  const os = match[1]!;
  return {
    platform: PLATFORM_MAP[os] ?? os,
    architecture: match[2]!,
  };
}

async function computeStreamingChecksum(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  await pipeline(stream, hash);
  return hash.digest("hex");
}

async function fetchReleaseAssetBuffer(
  asset: GitHubReleaseAsset,
  label: string,
): Promise<Buffer> {
  // `browser_download_url` comes from the GitHub API response, not from local
  // config, and github.com 302s release assets to objects.githubusercontent.com
  // — so following redirects is mandatory here, and following them NAIVELY is
  // the SSRF bypass #3649 was filed about. The guarded helper re-resolves,
  // filters and IP-pins every hop before it is dialed, so a redirect into
  // loopback / 169.254.169.254 / RFC1918 is refused rather than followed.
  //
  // This function fetches only release-artifact-manifest.json and its .ed25519
  // signature — the inputs to release artifact verification — so the ceiling is
  // the manifest one.
  const resp = await safeFetchFollowingRedirects(asset.browser_download_url, {
    headers: { "User-Agent": "breeze-api" },
    maxBytes: MAX_RELEASE_MANIFEST_BYTES,
    timeoutMs: RELEASE_FETCH_TIMEOUT_MS,
  });
  if (!resp.ok) {
    throw new Error(`Failed to download ${label}`);
  }
  return Buffer.from(await resp.arrayBuffer());
}

async function fetchTrustedReleaseManifest(
  assets: GitHubReleaseAsset[],
): Promise<TrustedReleaseManifest | null> {
  const manifestAsset = assets.find(
    (a) => a.name === "release-artifact-manifest.json",
  );
  const signatureAsset = assets.find(
    (a) => a.name === "release-artifact-manifest.json.ed25519",
  );
  const verificationRequired =
    process.env.NODE_ENV === "production" ||
    isReleaseArtifactManifestVerificationConfigured();

  if (!manifestAsset || !signatureAsset) {
    if (verificationRequired) {
      throw new Error(
        "No signed release artifact manifest found in release assets",
      );
    }
    console.warn(
      "[binarySync] Signed release artifact manifest not found; falling back to checksums.txt for non-production compatibility",
    );
    return null;
  }

  if (!isReleaseArtifactManifestVerificationConfigured()) {
    console.warn(
      "[binarySync] Release artifact manifest trust root is not configured; falling back to checksums.txt for non-production compatibility",
    );
    return null;
  }

  const [manifestBytes, signatureBytes] = await Promise.all([
    fetchReleaseAssetBuffer(manifestAsset, "release-artifact-manifest.json"),
    fetchReleaseAssetBuffer(
      signatureAsset,
      "release-artifact-manifest.json.ed25519",
    ),
  ]);

  return {
    manifest: manifestBytes.toString("utf8"),
    manifestBytes,
    signature: signatureBytes.toString("utf8").trim(),
    signatureBytes,
  };
}

async function parseChecksumsFallback(
  assets: GitHubReleaseAsset[],
): Promise<Map<string, string>> {
  const checksumAsset = assets.find((a) => a.name === "checksums.txt");
  if (!checksumAsset) {
    throw new Error("No checksums.txt found in release assets");
  }

  // Same asset-URL redirect chain as fetchReleaseAssetBuffer, and this is the
  // integrity fallback when no signed manifest is present — so it is the LAST
  // thing that should be reachable by an unvalidated redirect.
  const checksumResp = await safeFetchFollowingRedirects(
    checksumAsset.browser_download_url,
    {
      headers: { "User-Agent": "breeze-api" },
      maxBytes: MAX_CHECKSUMS_BYTES,
      timeoutMs: RELEASE_FETCH_TIMEOUT_MS,
    },
  );
  if (!checksumResp.ok) {
    throw new Error("Failed to download checksums.txt");
  }
  const checksumText = await checksumResp.text();

  const checksums = new Map<string, string>();
  for (const line of checksumText.split("\n")) {
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/);
    if (match?.[2] && match[1]) {
      checksums.set(match[2].trim(), match[1]);
    }
  }
  return checksums;
}

async function getReleaseAssetMetadata(args: {
  asset: GitHubReleaseAsset;
  trustedManifest: TrustedReleaseManifest | null;
  fallbackChecksums: Map<string, string> | null;
  releaseTag: string;
}): Promise<{
  checksum: string;
  size: number;
  releaseManifest?: string;
  manifestSignature?: string;
  signingKeyId?: string;
  edition: string;
  minOs: string | null;
} | null> {
  if (!args.trustedManifest) {
    const checksum = args.fallbackChecksums?.get(args.asset.name);
    if (!checksum) return null;
    // Legacy checksums.txt fallback (non-production only) predates the
    // edition field entirely — same default as an unset manifest field.
    return { checksum, size: args.asset.size, edition: EDITION_SELF_HOST, minOs: null };
  }

  let verified;
  try {
    verified = await verifyReleaseArtifactManifestAsset({
      assetName: args.asset.name,
      manifestBytes: args.trustedManifest.manifestBytes,
      signatureBytes: args.trustedManifest.signatureBytes,
      expectedRepository: getReleaseSourceRepository(),
      expectedRelease: args.releaseTag,
      requireDarwinMinOs: true,
    });
  } catch (err) {
    // #12169: a post-threshold darwin asset with no minOs is skipped (its
    // Macs stay on their current version) rather than aborting the whole
    // sync, which would also strand every Windows and Linux device.
    if (err instanceof ReleaseManifestMinOsMissingError) {
      reportMinOsMissing(args.asset.name, err);
      return null;
    }
    throw err;
  }

  // Defense in depth: this whole function only runs inside the GitHub sync
  // flow, so an asset labeled edition "hosted" here would mean a hosted
  // artifact somehow ended up in a public release manifest — refuse it
  // outright rather than register it.
  assertGithubFetchableEdition({ assetName: args.asset.name, edition: verified.edition });

  if (verified.size !== args.asset.size) {
    throw new Error(
      `Release artifact size mismatch for ${args.asset.name}: GitHub reports ${args.asset.size}, signed manifest reports ${verified.size}`,
    );
  }

  return {
    checksum: verified.sha256,
    size: verified.size,
    releaseManifest: args.trustedManifest.manifest,
    manifestSignature: args.trustedManifest.signature,
    signingKeyId: "release-artifact-manifest-ed25519",
    edition: verified.edition ?? EDITION_SELF_HOST,
    minOs: verified.minOs,
  };
}

const warnedMinOsMissingAssets = new Set<string>();

/** #12169: loud, deduped report of a darwin asset refused for a missing minOs. */
function reportMinOsMissing(assetName: string, err: ReleaseManifestMinOsMissingError): void {
  console.error(`[binarySync] Not registering ${assetName}: ${err.message}`);
  if (warnedMinOsMissingAssets.has(assetName)) return;
  warnedMinOsMissingAssets.add(assetName);
  captureException(err, undefined, {
    release_asset_name: assetName,
    manifest_refusal_reason: "not-distributable",
  });
}

async function scanBinaryDir(
  dir: string,
  component = "agent",
): Promise<BinaryInfo[]> {
  const results: BinaryInfo[] = [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[binarySync] ${component} binary directory not found: ${dir} (${msg})`,
    );
    return results;
  }

  for (const filename of entries) {
    const parsed = parseBinaryFilename(filename, component);
    if (!parsed) continue;

    const filePath = join(dir, filename);
    try {
      const checksum = await computeStreamingChecksum(filePath);
      const fileStat = await stat(filePath);

      results.push({
        filename,
        filePath,
        platform: parsed.platform,
        architecture: parsed.architecture,
        checksum,
        fileSize: BigInt(fileStat.size),
      });
    } catch (err) {
      console.error(`[binarySync] Failed to read ${filename}:`, err);
    }
  }

  return results;
}

// #6872: the Tauri Breeze Assist helper ships as installers
// (breeze-helper-windows.msi / -macos.dmg / -linux.AppImage), not as
// breeze-helper-{os}-{arch} raw binaries, so parseBinaryFilename can never
// match it. Map the HELPER_TARGETS asset names to (platform, arch) exactly
// as GitHub mode does — the one .dmg covers both macOS arches. Hosted prod
// runs BINARY_SOURCE=local and had ZERO helper rows for that reason: the
// heartbeat's bootstrap offer (helperUpgradeTo) resolved null and no device
// could ever install Assist.
// exported for tests (#6872)
export async function scanHelperInstallerDir(dir: string): Promise<BinaryInfo[]> {
  const results: BinaryInfo[] = [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[binarySync] helper installer directory not found: ${dir} (${msg}) — Breeze Assist install/upgrade unavailable`,
    );
    return results;
  }
  const present = new Set(entries);

  // One checksum per FILE, reused for every target that shares it (dmg).
  const checksums = new Map<string, { checksum: string; fileSize: bigint }>();
  for (const target of HELPER_TARGETS) {
    if (!present.has(target.assetName)) continue;
    const platform = GH_PLATFORM_MAP[target.goos];
    if (!platform) continue;
    const filePath = join(dir, target.assetName);
    try {
      let info = checksums.get(target.assetName);
      if (!info) {
        const checksum = await computeStreamingChecksum(filePath);
        const fileStat = await stat(filePath);
        info = { checksum, fileSize: BigInt(fileStat.size) };
        checksums.set(target.assetName, info);
      }
      results.push({
        filename: target.assetName,
        filePath,
        platform,
        architecture: target.goarch,
        checksum: info.checksum,
        fileSize: info.fileSize,
      });
    } catch (err) {
      console.error(`[binarySync] Failed to read ${target.assetName}:`, err);
    }
  }
  return results;
}

// Registers a set of locally-scanned binaries for one component (agent,
// watchdog, …) in agent_versions, signing each manifest so
// /agent-versions/:v/download returns 200 (the strict-signing check from #568
// rejects null manifest fields). The demote is scoped to `component` so
// registering a second component (e.g. watchdog, #1802) does NOT clear the
// agent's isLatest for the same platform/arch — the GitHub path's upsertVersion
// already scopes this way; the local path historically did not because agent was
// the only locally-registered component.
async function registerLocalBinaries(args: {
  binaries: BinaryInfo[];
  component: string;
  version: string;
  keyId: string;
  downloadUrlFor: (osParam: string, arch: string) => string;
}): Promise<void> {
  const { binaries, component, version, keyId, downloadUrlFor } = args;

  // Controlled fleet rollout (AGENT_AUTO_PROMOTE=false): register the binary
  // but never promote it to the fleet upgrade target. Skip the demote UPDATE,
  // insert with isLatest:false, and OMIT isLatest from the conflict `set` so
  // re-registering an already-promoted version never demotes it. When
  // auto-promote is on (default) behavior is byte-for-byte unchanged. Mirrors
  // the GitHub-source path (upsertVersion) so both registration paths behave
  // identically regardless of component.
  const autoPromote = getAgentAutoPromote();
  // A locally-scanned binary carries no per-asset edition claim of its own
  // (unlike a manifest-covered asset — see registerFromOfficialManifest
  // below), so it's stamped with this SERVER's own configured edition.
  const edition = getBinaryEdition();

  // #6098: own short system-scoped context around the write — this function's
  // caller no longer holds one across the fetch phase that produced `binaries`.
  await withSystemDbAccessContext(() => db.transaction(async (tx) => {
    for (const bin of binaries) {
      const osParam = bin.platform === "macos" ? "darwin" : bin.platform;
      const downloadUrl = downloadUrlFor(osParam, bin.architecture);

      const manifestObj = {
        version,
        component,
        platform: bin.platform,
        arch: bin.architecture,
        url: downloadUrl,
        checksum: bin.checksum,
        size: Number(bin.fileSize),
      };
      const releaseManifest = JSON.stringify(manifestObj);
      const manifestSignature = await signManifest(releaseManifest);
      // #12169: no signed floor exists on this path. A post-threshold darwin
      // binary staged here was built from this source, so it carries the
      // floor this source declares; anything else stays NULL (no floor).
      const localMinOs =
        bin.platform === "macos" && darwinMinOsRequired(bin.filename, version) ? DECLARED_MACOS_FLOOR : null;

      // Demote existing "isLatest" entries for this platform/arch/component/edition.
      if (autoPromote) {
        await tx
          .update(agentVersions)
          .set({ isLatest: false })
          .where(
            and(
              eq(agentVersions.platform, bin.platform),
              eq(agentVersions.architecture, bin.architecture),
              eq(agentVersions.component, component),
              eq(agentVersions.edition, edition),
              eq(agentVersions.isLatest, true),
            ),
          );
      }

      // Upsert the new version
      await tx
        .insert(agentVersions)
        .values({
          version,
          component,
          platform: bin.platform,
          architecture: bin.architecture,
          downloadUrl,
          checksum: bin.checksum,
          fileSize: bin.fileSize,
          isLatest: autoPromote,
          releaseManifest,
          manifestSignature,
          signingKeyId: keyId,
          edition,
          minOsVersion: localMinOs,
        })
        .onConflictDoUpdate({
          // Match the actual unique constraint
          // (version, platform, architecture, component, edition).
          target: [
            agentVersions.version,
            agentVersions.platform,
            agentVersions.architecture,
            agentVersions.component,
            agentVersions.edition,
          ],
          set: {
            downloadUrl,
            checksum: bin.checksum,
            fileSize: bin.fileSize,
            releaseManifest,
            manifestSignature,
            signingKeyId: keyId,
            minOsVersion: keepKnownMinOs(),
            ...(autoPromote ? { isLatest: true } : {}),
          },
        });
    }
  }));
}

// Official-manifest local registration (BYO signing edition follow-up).
//
// AGENT_BINARY_DIR (e.g. /data/binaries/agent) is a subdirectory of the
// binaries volume root (e.g. /data/binaries — see VIEWER_BINARY_DIR and
// HELPER_BINARY_DIR, siblings under the same root in docker-compose.yml). If
// an operator has staged an official release-artifact-manifest.json +
// release-artifact-manifest.json.ed25519 pair at that root (e.g. by copying
// them alongside the binaries during their own image build or volume seed),
// registering FROM that manifest — instead of re-signing a fresh
// per-deployment manifest — lets self-host agents verify updates against the
// well-known release key embedded in the agent binary, with zero
// per-deployment key distribution required.
function officialManifestPairPaths(agentBinaryDir: string): {
  manifestPath: string;
  signaturePath: string;
} {
  const root = dirname(resolve(agentBinaryDir));
  return {
    manifestPath: join(root, "release-artifact-manifest.json"),
    signaturePath: join(root, "release-artifact-manifest.json.ed25519"),
  };
}

async function readFileIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

// Absent (either file) is not an error: registration falls back to the
// per-deployment key. It is logged, naming the missing file, because the
// binaries image does not ship the pair (#11870) — without this line an
// operator who expected the official manifest had no sign it was not used.
async function loadOfficialLocalManifestPair(
  agentBinaryDir: string,
): Promise<{ manifestBytes: Buffer; signatureBytes: Buffer } | null> {
  const { manifestPath, signaturePath } = officialManifestPairPaths(agentBinaryDir);
  const [manifestBytes, signatureBytes] = await Promise.all([
    readFileIfPresent(manifestPath),
    readFileIfPresent(signaturePath),
  ]);
  if (manifestBytes && signatureBytes) return { manifestBytes, signatureBytes };
  const missing = [
    manifestBytes ? null : manifestPath,
    signatureBytes ? null : signaturePath,
  ].filter((path): path is string => path !== null);
  console.warn(
    `[binarySync] ${missing.join(" and ")} not found; registering local binaries with the per-deployment signing key instead of the official release manifest. ` +
      `To use the official manifest, stage the release's manifest pair at ${dirname(manifestPath)}: see ${RELEASE_MANIFEST_PAIR_DOCS_URL}`,
  );
  return null;
}

// Per-(component, assetName) dedup for the "policy-refused / mismatched
// manifest asset" report below (D4, #3836). syncBinaries() only runs at boot
// (index.ts), so in practice this fires at most once per process per asset —
// but it exists for the same reason warnedMissingPinBuilds
// (routes/agents/helpers.ts) does: a persistent misconfig (e.g. today's
// unsigned hosted darwin artifacts, see below) must not flood Sentry on
// every future call site that resyncs.
const warnedRefusedManifestAssets = new Set<string>();

/** Test-only: reset the per-asset refusal dedup between cases. */
export function __resetRefusedManifestAssetWarnCache(): void {
  warnedRefusedManifestAssets.clear();
  warnedMinOsMissingAssets.clear();
}

// verifyReleaseArtifactManifestAsset's ReleaseManifestAssetLookupError covers
// two very different shapes: the asset name isn't in the manifest's `assets`
// array at all (the legitimate local/BYO case — this component simply isn't
// covered by the staged official manifest), and the asset name IS present but
// its entry is malformed (invalid/missing sha256 or size) or the manifest
// fails a repository/release identity check. Only the former is "absent";
// the latter is a manifest that affirmatively claims to cover this asset
// with garbage or mismatched metadata, which must fail closed exactly like a
// distributability-policy refusal.
//
// This checks the typed ReleaseManifestAssetAbsentError subclass — thrown
// ONLY at selectManifestAsset's "not found in assets" site
// (releaseArtifactManifest.ts) — not `.message` text. A substring match on
// the message was tried first and rejected in review: `.message` is not a
// contract, so any OTHER lookup-error message coincidentally gaining a
// matching substring would misclassify a present-but-malformed entry as
// absent and let it through the ungated fallback — the exact fail-open
// direction this task closes (D4, #3836, fix round 1).
function isAssetAbsentFromManifest(err: unknown): boolean {
  return err instanceof ReleaseManifestAssetAbsentError;
}

// BREEZE-1Z: the descriptive message below is DELETED by `scrubEvent` before
// the event leaves the process, so the production issue could not say which
// component, which asset, or why — and the INTENDED refusal (today's unsigned
// darwin artifacts, see the NOTE on registerFromOfficialManifest) was
// therefore indistinguishable from a genuine trust regression. These three
// tags are the whole triage surface, so all three are bounded on purpose.
//
// The reason is a CLASS-derived classification, never `err.message`: the
// underlying messages interpolate the offending platformTrust/edition/sha256
// values, which is unbounded and would make the tag useless for grouping. The
// mapping keys off the typed error classes for the same reason
// `isAssetAbsentFromManifest` does — `.message` text is not a contract.
export type ManifestRefusalReason =
  | "checksum-mismatch"
  | "not-distributable"
  | "manifest-entry-invalid"
  | "manifest-signature-invalid"
  | "unclassified";

export function classifyManifestRefusal(err: unknown): ManifestRefusalReason {
  if (err instanceof ReleaseAssetNotDistributableError) return "not-distributable";
  // Checked after the absent subclass is already handled by the caller, so any
  // lookup error reaching here means "present in the manifest but malformed,
  // or an identity mismatch".
  if (err instanceof ReleaseManifestAssetLookupError) return "manifest-entry-invalid";
  if (err instanceof ReleaseManifestSignatureError) return "manifest-signature-invalid";
  return "unclassified";
}

// Reports (console.error + deduped captureException) a manifest asset that
// was PRESENT but refused, or whose local file disagrees with the manifest's
// claim for it — the two "fail closed" branches of registerFromOfficialManifest
// below. Never called for the "genuinely absent from the manifest" branch,
// which is the legitimate local/BYO case and keeps its own (non-Sentry)
// console.warn.
function reportRefusedManifestAsset(
  component: string,
  assetName: string,
  err: unknown,
  // Explicit at the checksum call site, which passes a plain string rather
  // than a typed error and so cannot be classified from the value alone.
  reason: ManifestRefusalReason = classifyManifestRefusal(err),
): void {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(
    `[binarySync] Refusing to register ${component} asset ${assetName} from the official release manifest — fail closed, excluded from the per-deployment fallback too: ${detail}`,
  );
  const key = `${component}:${assetName}`;
  if (warnedRefusedManifestAssets.has(key)) return;
  warnedRefusedManifestAssets.add(key);
  captureException(
    new Error(
      `[binarySync] Official-manifest asset registration refused (D4, #3836): ${component} asset ${assetName} is present in the manifest but was rejected — ${detail}. Excluded from BOTH the official-manifest path and the per-deployment re-sign fallback (fail closed): registerLocalBinaries has no distributability gate, so falling back would silently serve the very artifact the manifest (or its checksum) refused.`,
    ),
    undefined,
    {
      binary_component: component,
      release_asset_name: assetName,
      manifest_refusal_reason: reason,
    },
  );
}

// Registers whichever of `binaries` the official manifest actually covers
// (matched by on-disk filename == manifest asset name), verifying each
// asset's checksum against the LOCAL file before trusting the manifest's
// claim for it.
//
// Three outcomes per binary:
//   - genuinely ABSENT from the manifest (no entry for this filename at all)
//     → left unregistered here; the caller falls back to registerLocalBinaries
//     (deploy-key re-sign). This is the legitimate local/BYO case: a
//     self-hoster's staged official manifest simply doesn't claim to cover
//     this component/asset.
//   - PRESENT but refused (assertDistributableReleaseAsset's policy checks,
//     unknown platformTrust/edition vocabulary, or a malformed sha256/size
//     entry) or PRESENT with a checksum that disagrees with the local file
//     → FAIL CLOSED: not registered here AND excluded from the
//     registerLocalBinaries fallback (see excludedFilenames below). A
//     policy-refused or mismatched artifact must never be served through the
//     weaker per-deployment-resign path, which has no distributability gate
//     at all — this is exactly how unsigned darwin binaries (manifest-labeled
//     release-workflow-produced, refused because darwin Mach-Os require
//     macos-developer-id-notarization-required) shipped to production macOS
//     devices with the trust policy silently bypassed (D4, #3836).
//
// NOTE: with this fail-closed behavior and TODAY's (unsigned) hosted darwin
// release artifacts, a fresh local sync registers NO macOS agent rows — every
// darwin binary hits the "present but refused" branch above. That is the
// INTENDED outcome, not a bug: macOS serving resumes once D2 (signed darwin
// artifacts + manifest coverage) ships a manifest that actually labels them
// macos-developer-id-notarization-required.
async function registerFromOfficialManifest(args: {
  binaries: BinaryInfo[];
  component: string;
  version: string;
  manifestBytes: Buffer;
  signatureBytes: Buffer;
  downloadUrlFor: (osParam: string, arch: string) => string;
}): Promise<{ registeredFilenames: Set<string>; excludedFilenames: Set<string> }> {
  const { binaries, component, version, manifestBytes, signatureBytes, downloadUrlFor } = args;
  const autoPromote = getAgentAutoPromote();
  const manifestString = manifestBytes.toString("utf8");
  const signatureString = signatureBytes.toString("utf8").trim();
  const registeredFilenames = new Set<string>();
  // Present-but-refused or checksum-mismatched assets (D4, #3836) — the
  // caller must exclude these from the registerLocalBinaries fallback too,
  // not just skip them here.
  const excludedFilenames = new Set<string>();

  // #6098: own short system-scoped context around the write.
  await withSystemDbAccessContext(() => db.transaction(async (tx) => {
    for (const bin of binaries) {
      let verified;
      try {
        verified = await verifyReleaseArtifactManifestAsset({
          assetName: bin.filename,
          manifestBytes,
          signatureBytes,
          requireDarwinMinOs: true,
        });
      } catch (err) {
        if (isAssetAbsentFromManifest(err)) {
          console.warn(
            `[binarySync] Official release manifest does not cover ${bin.filename}: ${err instanceof Error ? err.message : err}`,
          );
          continue;
        }
        // Present in the manifest but refused: distributability policy,
        // unknown platformTrust/edition vocabulary, or a malformed
        // sha256/size entry. Fail closed — see the function doc comment.
        reportRefusedManifestAsset(component, bin.filename, err);
        excludedFilenames.add(bin.filename);
        continue;
      }

      if (verified.sha256 !== bin.checksum) {
        reportRefusedManifestAsset(
          component,
          bin.filename,
          `Checksum mismatch between the local file (${bin.checksum}) and the official release manifest (${verified.sha256}) for ${bin.filename}`,
          "checksum-mismatch",
        );
        excludedFilenames.add(bin.filename);
        continue;
      }

      const edition = verified.edition ?? EDITION_SELF_HOST;
      const osParam = bin.platform === "macos" ? "darwin" : bin.platform;
      const downloadUrl = downloadUrlFor(osParam, bin.architecture);

      if (autoPromote) {
        await tx
          .update(agentVersions)
          .set({ isLatest: false })
          .where(
            and(
              eq(agentVersions.platform, bin.platform),
              eq(agentVersions.architecture, bin.architecture),
              eq(agentVersions.component, component),
              eq(agentVersions.edition, edition),
              eq(agentVersions.isLatest, true),
            ),
          );
      }

      await tx
        .insert(agentVersions)
        .values({
          version,
          component,
          platform: bin.platform,
          architecture: bin.architecture,
          downloadUrl,
          checksum: verified.sha256,
          fileSize: BigInt(verified.size),
          isLatest: autoPromote,
          releaseManifest: manifestString,
          manifestSignature: signatureString,
          signingKeyId: "release-artifact-manifest-ed25519",
          edition,
          minOsVersion: verified.minOs,
        })
        .onConflictDoUpdate({
          target: [
            agentVersions.version,
            agentVersions.platform,
            agentVersions.architecture,
            agentVersions.component,
            agentVersions.edition,
          ],
          set: {
            downloadUrl,
            checksum: verified.sha256,
            fileSize: BigInt(verified.size),
            releaseManifest: manifestString,
            manifestSignature: signatureString,
            signingKeyId: "release-artifact-manifest-ed25519",
            minOsVersion: keepKnownMinOs(),
            ...(autoPromote ? { isLatest: true } : {}),
          },
        });

      registeredFilenames.add(bin.filename);
    }
  }));

  return { registeredFilenames, excludedFilenames };
}

/**
 * The GitHub release tag boot-time sync is pinned to (#3742).
 *
 * Boot sync used to fetch `/releases/latest` unconditionally, which — with
 * AGENT_AUTO_PROMOTE defaulting to true — promoted isLatest past the deployed
 * images on a mere API restart: the heartbeat then told agents to upgrade to a
 * version whose assets the redirect couldn't serve, and every attempt died on
 * checksum mismatch. Pinning sync to this version makes "a self-hoster's fleet
 * moves when THEY upgrade their server" the default.
 *
 * NOTE (#3499): this used to also be the only release whose bytes the server
 * could serve, because every `/api/v1/agents/download/*` redirect was built
 * from getGithubReleaseVersion(). That is no longer true — the redirect now
 * follows the promoted `agent_versions` row, so the bytes and the checksum
 * agree by construction and a stale sync can no longer produce the mismatch
 * described above. This pin still governs which release boot sync REGISTERS
 * (and, under AGENT_AUTO_PROMOTE=true, promotes).
 *
 * Returns undefined when no version is pinned (BREEZE_VERSION unset or
 * literally "latest"), preserving the previous /releases/latest behaviour for
 * deployments that deliberately float.
 */
export function pinnedGithubReleaseTag(): string | undefined {
  const version = getGithubReleaseVersion().trim();
  if (!version || version === "latest") return undefined;
  return `v${version.replace(/^v/, "")}`;
}

function unpublishedPinnedReleaseHint(pinnedTag: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return (
    `[binarySync] GitHub sync of pinned release ${pinnedTag} FAILED (${reason}). ` +
    `No agent binaries were registered for this version, so the fleet stays on ` +
    `the last successfully synced release: agent_versions is unchanged, and ` +
    `since #3499 the download routes serve that same promoted release, so ` +
    `installs and upgrades keep working — they just will not advance to ` +
    `${pinnedTag}. To move the fleet, publish ${pinnedTag}, or set ` +
    `BINARY_VERSION to a PUBLISHED release so boot sync can register it. There ` +
    `is deliberately no fallback to /releases/latest (#3742).`
  );
}

function pinnedReleaseNetworkFailureHint(pinnedTag: string, err: unknown): string {
  return (
    `[binarySync] GitHub sync of pinned release ${pinnedTag} FAILED (${describeFetchFailure(err)}). ` +
    `This looks transient (a network error or a GitHub outage), not a missing release: nothing was registered for ${pinnedTag} yet, ` +
    `so the fleet stays on the last successfully synced release until a sync succeeds.`
  );
}

/**
 * Server-only boots (the image carries BREEZE_BINARIES_VERSION) never write
 * agent_versions, in either binary-source mode: the binaries they pair with
 * were registered — and, under AGENT_AUTO_PROMOTE, promoted — when that full
 * release was deployed, and re-registering on every server-only boot would
 * re-stamp isLatest (silently reverting a manual fleet promotion). This only
 * READS the registration state so an operator who skipped the full release
 * learns why the fleet does not move. Best-effort: never throws.
 */
async function reportServerOnlyBoot(paired: string): Promise<void> {
  const server = process.env.BREEZE_VERSION?.trim() || "unset";
  const binaries = getBinariesVersion().replace(/^v/, "");
  const pairing = `server ${server} pairs with binaries ${binaries}`;
  try {
    const state = await getVersionRegistrationState(binaries);
    if (isVersionRegistrationComplete(state)) {
      console.log(
        `[binarySync] server-only pairing: ${pairing}, already registered — skipping agent_versions registration`,
      );
      return;
    }
    console.warn(
      `[binarySync] server-only pairing: ${pairing}, but binaries ${binaries} is not fully registered in agent_versions ` +
        `(agent rows: ${state.agentRows.length}, backup rows: ${state.hasBackup ? "yes" : "no"}). ` +
        `Server-only boots never write agent_versions, so the fleet stays on its current promoted release. ` +
        `Deploy the full release v${binaries} first, or register it with POST /api/v1/agent-versions/sync-github?version=v${binaries}.` +
        (paired.replace(/^v/, "") !== binaries
          ? ` (BINARY_VERSION overrides the image pairing ${paired}.)`
          : ""),
    );
  } catch (err) {
    console.error(
      `[binarySync] server-only pairing: ${pairing}; could not read agent_versions registration state (no writes attempted): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Mirrors every staged binaries directory to S3 under the prefix the download
// paths read it from. Both sides take the key from services/binaryStores.ts,
// so a component can never be uploaded under one prefix and read from another
// (#7515) — and because every deploy re-runs this, no S3 object a download
// reads can outlive the release it was staged with.
//
// #12843: each directory is ALSO mirrored to `<prefix>/versions/<version>/`,
// keyed by the volume's VERSION file (the same version the files are
// registered under). The unversioned keys follow the volume, which a deploy
// overwrites in place; the versioned ones are never overwritten by a later
// release, so a promoted release stays downloadable for a `?version=` pin
// (install.ps1 always pins) through the deploy -> promote window.
async function syncBinaryDirsToS3(version: string): Promise<void> {
  if (!isS3Configured()) return;
  const retainVersion = isRetainableReleaseVersion(version);
  if (!retainVersion) {
    console.warn(
      `[binarySync] not keeping a versioned S3 copy of the binaries: volume version ${JSON.stringify(version)} is not a release version (set BINARY_VERSION_FILE to the volume's VERSION file). ` +
        "Until it is, a download pinned to an earlier promoted release (the Windows install command always pins) fails after the next deploy until that deploy is promoted (#12843).",
    );
    captureException(
      new Error("binary S3 kept-copy sync skipped: the binaries volume version is not a release version"),
      undefined,
      { binary_s3_sync: "versioned_copy_skipped" },
    );
  }
  for (const { dir, s3Prefix } of s3SyncTargets()) {
    const result = await syncDirectory(dir, s3Prefix);
    console.log(
      `[binarySync] S3 ${s3Prefix} sync: ${result.uploaded} uploaded, ${result.skipped} skipped` +
        (result.errors.length > 0 ? `, ${result.errors.length} errors` : ""),
    );
    for (const err of result.errors) {
      console.error(`[binarySync] S3 ${s3Prefix} sync error: ${err}`);
    }
    // #7574: agent_versions already advertises these files' checksums, so a
    // key whose upload failed must never serve its previous object.
    // syncDirectory tombstones it (downloads fall back to disk) and deletes
    // the stale object best-effort; this is the alertable signal that the
    // bandwidth offload is degraded for those files. Not fatal: the staged
    // bytes on disk match the registered checksum, and failing boot over an
    // S3 blip would take every API route down with it.
    if (result.failedKeys.length > 0) {
      console.error(
        `[binarySync] S3_SYNC_UPLOAD_FAILED prefix=${s3Prefix} keys=${result.failedKeys.join(",")} — ` +
          "these files are served from disk until a later sync uploads them",
      );
      captureException(
        new Error(`binary S3 sync: ${result.failedKeys.length} upload(s) failed under ${s3Prefix}/`),
        undefined,
        { binary_s3_sync: "upload_failed", binary_s3_prefix: s3Prefix },
      );
    }

    if (retainVersion) {
      await syncVersionedCopy(dir, versionedS3Prefix(s3Prefix, version));
    }
  }
}

// The kept copy is a second, independent mirror: a failure here never touches
// the unversioned keys the current release serves. A key whose upload failed
// keeps whatever object it already had (evictOnFailure: false): a versioned key
// only ever holds that release's bytes, so the existing object is the only
// copy and a transient fault on a restart must not delete it.
async function syncVersionedCopy(dir: string, prefix: string): Promise<void> {
  const result = await syncDirectory(dir, prefix, { evictOnFailure: false });
  console.log(
    `[binarySync] S3 ${prefix} (kept copy) sync: ${result.uploaded} uploaded, ${result.skipped} skipped` +
      (result.errors.length > 0 ? `, ${result.errors.length} errors` : ""),
  );
  for (const err of result.errors) {
    console.error(`[binarySync] S3 ${prefix} sync error: ${err}`);
  }
  if (result.failedKeys.length > 0 || result.readFailed) {
    const what = result.readFailed ? "directory unreadable" : `keys=${result.failedKeys.join(",")}`;
    console.error(
      `[binarySync] S3_VERSIONED_COPY_FAILED prefix=${prefix} ${what} — ` +
        "a download pinned to this release fails after the next deploy until that deploy is promoted",
    );
    captureException(
      new Error(
        result.readFailed
          ? `binary S3 kept-copy sync: could not read the directory for ${prefix}/`
          : `binary S3 kept-copy sync: ${result.failedKeys.length} upload(s) failed under ${prefix}/`,
      ),
      undefined,
      { binary_s3_sync: "versioned_copy_failed", binary_s3_prefix: prefix },
    );
  }
}

// ─── Read-only database (#11731) ────────────────────────────────────────────
//
// Hosted runs BINARY_SOURCE=local, where a syncBinaries() failure is fatal at
// boot (index.ts). Local registration used to rewrite every agent_versions row
// for the volume on every boot (a demote UPDATE plus an upsert), so a database
// the provider had switched to read-only crash-looped the API even when
// nothing had changed. On a read-only database the local path now only reads:
// it compares the volume with what is registered, writes nothing, and when a
// write is genuinely needed it defers the whole registration to a retry that
// runs once the database accepts writes again. The writable path is unchanged.
//
// BINARY_SOURCE=github (#11741) has no read-only path: its boot sync is
// non-fatal, and a sync whose writes are refused as read-only joins the same
// deferral (scheduleGithubSyncRetry), as does a network retry that reaches a
// read-only database. A deferred github sync that then fails on the network
// hands back to the bounded network retry.

/** How often a deferred registration checks whether the database is writable. */
const DEFERRED_SYNC_RETRY_MS = 60_000;

let binarySyncDeferred = false;
let deferredRetryTimer: NodeJS.Timeout | null = null;
let deferredRetryInFlight: Promise<void> | null = null;
/** Retries whose probe read writable but whose writes were still refused. */
let deferredWriteRefusals = 0;
const DEFERRED_REFUSAL_REMINDER_EVERY = 30;
/**
 * Set while a retry runs syncBinaries(), and for the whole of a
 * BINARY_SOURCE=github syncBinaries() (boot, network retry, deferred retry;
 * the POST sync-github route calls syncFromGitHub directly and is unaffected).
 * The per-component catches below (user-helper, helper, watchdog, backup, each
 * GitHub upsert, the current-version safety net) swallow errors on a normal
 * local boot; with this set a read-only failure reaches the caller, so the
 * registration is deferred (or stays deferred) instead of reading as done
 * with rows missing. The probe and the writes can use different pooled
 * sessions, and one opened while the database was read-only keeps that
 * default.
 */
let propagateReadOnlyFailures = false;

function rethrowReadOnlyDuringRetry(err: unknown): void {
  if (propagateReadOnlyFailures && isReadOnlySqlError(err)) throw err;
}

/** True while a registration is waiting for the database to accept writes. */
export function isBinarySyncDeferred(): boolean {
  return binarySyncDeferred;
}

/** Stops the retry timer (shutdown, tests). Leaves the deferred flag as is. */
export function stopDeferredBinarySyncRetry(): void {
  if (deferredRetryTimer) clearInterval(deferredRetryTimer);
  deferredRetryTimer = null;
}

/**
 * Whether the database is read-only. An unanswerable probe reads as writable,
 * so the normal path runs and fails (or not) exactly as it did before.
 */
async function databaseIsReadOnly(): Promise<boolean> {
  try {
    return await withSystemDbAccessContext(async () =>
      isReadOnlyProbeResult(await db.execute(sql.raw(TRANSACTION_READ_ONLY_PROBE_SQL))),
    );
  } catch (err) {
    console.warn(
      `[binarySync] Could not check whether the database is read-only; running the normal registration: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

function deferBinarySyncForReadOnly(detail: string): void {
  if (!binarySyncDeferred) {
    console.warn(
      `[binarySync] Database is read-only (SQLSTATE 25006); binary registration deferred: ${detail}. ` +
        "Agents are offered the versions already registered. Registration runs automatically " +
        `once the database accepts writes (checked every ${DEFERRED_SYNC_RETRY_MS / 1000}s).`,
    );
  }
  binarySyncDeferred = true;
  if (!deferredRetryTimer) {
    deferredRetryTimer = setInterval(() => {
      void retryDeferredBinarySync();
    }, DEFERRED_SYNC_RETRY_MS);
    deferredRetryTimer.unref?.();
  }
}

/**
 * One retry of a deferred registration. Quiet while the database is still
 * read-only. Once it is writable, runs the full syncBinaries(): success clears
 * the deferral; any other failure is reported and stops the retries (the
 * deferral stays visible on /health/ready until a restart).
 */
export async function retryDeferredBinarySync(): Promise<void> {
  if (!binarySyncDeferred) return;
  if (deferredRetryInFlight) return deferredRetryInFlight;
  deferredRetryInFlight = (async () => {
    try {
      if (await databaseIsReadOnly()) return;
      binarySyncDeferred = false;
      propagateReadOnlyFailures = true;
      try {
        await syncBinaries();
      } finally {
        propagateReadOnlyFailures = false;
      }
      if (!binarySyncDeferred) {
        stopDeferredBinarySyncRetry();
        console.log("[binarySync] Deferred binary registration completed; the database accepts writes again");
      }
    } catch (err) {
      if (isReadOnlySqlError(err)) {
        // A write still hit a read-only session; keep waiting. Normally that
        // clears once the stale sessions are recycled; say so periodically if
        // it does not (a leaked read-only transaction would look the same).
        binarySyncDeferred = true;
        deferredWriteRefusals += 1;
        if (deferredWriteRefusals % DEFERRED_REFUSAL_REMINDER_EVERY === 0) {
          console.warn(
            `[binarySync] Deferred binary registration: the database reads writable but writes were still refused ` +
              `${deferredWriteRefusals} times; still retrying. Last error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      if (githubSyncRetryStopped && isTransientSyncFailure(err)) {
        // Shutting down: a network failure now is not worth a report.
        binarySyncDeferred = true;
        return;
      }
      // github mode: the database is writable now, but the release lookup hit
      // a network failure. That is the bounded network retry's job (#11641).
      if (scheduleGithubSyncRetry(err)) {
        stopDeferredBinarySyncRetry();
        return;
      }
      binarySyncDeferred = true;
      stopDeferredBinarySyncRetry();
      console.error(
        "[binarySync] Deferred binary registration failed after the database became writable; restart the API to retry:",
        err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        area: "binary_sync_deferred_retry",
      });
    } finally {
      deferredRetryInFlight = null;
    }
  })();
  return deferredRetryInFlight;
}

/**
 * Read-only counterpart of the local registration below: no writes and no
 * GitHub fallback (both would write). A scanned binary counts as registered
 * when agent_versions holds a row for this version with the same component,
 * platform, architecture and checksum, which is what the writable path would
 * (re)write for it.
 */
async function syncLocalBinariesReadOnly(args: {
  agentBinaryDir: string;
  version: string;
  expectedVersion: string | undefined;
}): Promise<void> {
  const { agentBinaryDir, version, expectedVersion } = args;
  if (expectedVersion && expectedVersion !== "latest" && version !== "unknown" && version !== expectedVersion) {
    deferBinarySyncForReadOnly(`the binaries volume has v${version} but BREEZE_VERSION=${expectedVersion}`);
    return;
  }

  const scanned: Array<{ component: string; binaries: BinaryInfo[] }> = [
    { component: "agent", binaries: await scanBinaryDir(agentBinaryDir) },
    { component: "user-helper", binaries: await scanBinaryDir(agentBinaryDir, "user-helper") },
    { component: "watchdog", binaries: await scanBinaryDir(agentBinaryDir, "watchdog") },
    { component: "backup", binaries: await scanBinaryDir(agentBinaryDir, "backup") },
    { component: "helper", binaries: await scanHelperInstallerDir(binaryStoreDir("helper")) },
  ];
  if (scanned[0]!.binaries.length === 0) {
    // The writable path would fall back to a GitHub sync here (refused for a
    // hosted edition, which throws exactly as it does when writable).
    assertLocalGithubFallbackAllowed(`no local agent binaries found in ${agentBinaryDir}`);
    deferBinarySyncForReadOnly(`no local agent binaries found in ${agentBinaryDir}`);
    return;
  }

  const registered = await withSystemDbAccessContext(() =>
    db
      .select({
        component: agentVersions.component,
        platform: agentVersions.platform,
        architecture: agentVersions.architecture,
        checksum: agentVersions.checksum,
      })
      .from(agentVersions)
      .where(eq(agentVersions.version, version)),
  );
  const have = new Set(registered.map((r) => `${r.component}|${r.platform}|${r.architecture}|${r.checksum}`));
  const all = scanned.flatMap(({ component, binaries }) =>
    binaries.map((b) => ({ component, key: `${component}|${b.platform}|${b.architecture}|${b.checksum}`, filename: b.filename })),
  );
  const missing = all.filter((b) => !have.has(b.key));
  if (missing.length > 0) {
    const shown = missing.slice(0, 5).map((b) => b.filename).join(", ");
    deferBinarySyncForReadOnly(
      `${missing.length} of ${all.length} binaries in the volume are not registered for version ${version} (${shown}${missing.length > 5 ? ", ..." : ""})`,
    );
    return;
  }
  console.log(
    `[binarySync] Database is read-only; all ${all.length} binaries in the volume are already registered for version ${version}. Nothing to write.`,
  );
}

// ── Boot-time GitHub sync: retry network failures (#11641) ─────────────────
//
// In BINARY_SOURCE=github mode a failed boot sync is non-fatal: nothing is
// registered for the release and the fleet stays on the last synced one. A
// NETWORK failure (a stalled connect, a reset, a resolver blip) is usually
// gone a minute later, but boot ran the sync once and never again, so the
// fleet stayed behind until some later restart happened to get through. Boot
// now hands a network failure to this bounded background retry. It runs off
// the boot path on purpose: the HTTP server starts only after boot sync
// returns, so retrying inline would hold the whole API down for minutes.

/** Wait before each retry; the length is the retry budget. ~15.5 minutes in all. */
export const GITHUB_SYNC_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 240_000, 480_000];

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

/** Messages `safeFetch` uses for an idle timeout or a peer that went away. */
const TRANSIENT_NETWORK_MESSAGES = [
  /^request timed out after \d+ms$/,
  /^connection closed before a response was received$/,
  /^response closed before the body was complete$/,
  /^socket hang up$/,
];

/** A GitHub gateway error (`syncFromGitHubRelease`): an outage, usually brief. */
const TRANSIENT_GITHUB_STATUS = /^GitHub API error: (502|503|504)$/;

/**
 * Whether `err` is a transient failure worth retrying: a timeout, a refused or
 * reset connection, an unreachable host, a resolver failure, or a GitHub
 * 502/503/504. Policy refusals (`SsrfBlockedError`), oversized bodies and
 * other HTTP statuses (404 unpublished, 403 rate limit) are not: a retry
 * within minutes would get the same answer. Follows `cause` and
 * `AggregateError`.
 */
export function isTransientSyncFailure(err: unknown, depth = 0): boolean {
  if (!(err instanceof Error) || depth > 5) return false;
  if (TRANSIENT_GITHUB_STATUS.test(err.message)) return true;
  if (err instanceof SsrfBlockedError || err instanceof ResponseTooLargeError) return false;
  if (err instanceof ResponseHeadersTimeoutError || err instanceof ResponseDeadlineError) return true;
  const code = (err as NodeJS.ErrnoException).code;
  if (typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code)) return true;
  if (TRANSIENT_NETWORK_MESSAGES.some((re) => re.test(err.message))) return true;
  if (err instanceof AggregateError && err.errors.some((e) => isTransientSyncFailure(e, depth + 1))) {
    return true;
  }
  return isTransientSyncFailure(err.cause, depth + 1);
}

let githubSyncRetryTimer: NodeJS.Timeout | null = null;
let githubSyncRetryRunning = false;
/** Set by stopGithubSyncRetry() (shutdown): nothing in flight schedules anything further. */
let githubSyncRetryStopped = false;

/** True while a background retry of the boot-time GitHub sync is scheduled or running. */
export function isGithubSyncRetryPending(): boolean {
  return githubSyncRetryTimer !== null || githubSyncRetryRunning;
}

/**
 * Cancels the retry for the rest of the process (shutdown, tests): clears a
 * scheduled attempt, an attempt already in flight finishes without scheduling
 * another, and scheduleGithubSyncRetry() schedules nothing afterwards.
 */
export function stopGithubSyncRetry(): void {
  githubSyncRetryStopped = true;
  if (githubSyncRetryTimer) clearTimeout(githubSyncRetryTimer);
  githubSyncRetryTimer = null;
}

/**
 * Boot's syncBinaries() failed with `err`. In BINARY_SOURCE=github mode, a
 * network failure schedules a bounded background retry, and a write refused
 * because the database is read-only (#11741) defers the sync until the
 * database accepts writes (the same deferral local mode uses, reported as
 * `binarySyncPending` on /health/ready). Anything else is left as boot
 * already reported it. Returns whether a retry is pending.
 */
export function scheduleGithubSyncRetry(err: unknown): boolean {
  // After shutdown (stopGithubSyncRetry) nothing is scheduled again.
  if (getBinarySource() !== "github" || githubSyncRetryStopped) return false;
  if (isReadOnlySqlError(err)) {
    deferGithubSyncForReadOnly();
    return true;
  }
  if (!isTransientSyncFailure(err)) return false;
  if (isGithubSyncRetryPending()) return true;
  scheduleGithubSyncAttempt(1, err);
  return true;
}

function deferGithubSyncForReadOnly(): void {
  deferBinarySyncForReadOnly(
    `the GitHub sync of release ${pinnedGithubReleaseTag() ?? "latest"} could not write agent_versions`,
  );
}

function scheduleGithubSyncAttempt(retry: number, lastErr: unknown): void {
  const total = GITHUB_SYNC_RETRY_DELAYS_MS.length;
  const delayMs = GITHUB_SYNC_RETRY_DELAYS_MS[retry - 1]!;
  const tag = pinnedGithubReleaseTag() ?? "latest";
  console.warn(
    `[binarySync] GitHub sync of release ${tag} failed with a transient error (${describeFetchFailure(lastErr)}); ` +
      `retry ${retry} of ${total} in ${delayMs / 1000}s`,
  );
  githubSyncRetryTimer = setTimeout(() => {
    githubSyncRetryTimer = null;
    runGithubSyncRetry(retry).catch((err: unknown) => {
      // runGithubSyncRetry handles its own failures; this only catches a bug
      // in that handling, which must not surface as an unhandled rejection.
      console.error("[binarySync] GitHub sync retry crashed:", err);
    });
  }, delayMs);
  githubSyncRetryTimer.unref?.();
}

async function runGithubSyncRetry(retry: number): Promise<void> {
  const total = GITHUB_SYNC_RETRY_DELAYS_MS.length;
  const tag = pinnedGithubReleaseTag() ?? "latest";
  githubSyncRetryRunning = true;
  try {
    console.log(`[binarySync] Retrying GitHub sync of release ${tag} (retry ${retry} of ${total})`);
    await syncBinaries();
    console.log(`[binarySync] GitHub sync of release ${tag} succeeded on retry ${retry}`);
  } catch (err) {
    if (isReadOnlySqlError(err)) {
      // The network is back but the database is read-only (#11741): wait for
      // it to accept writes instead of spending the remaining network retries.
      if (!githubSyncRetryStopped) deferGithubSyncForReadOnly();
      return;
    }
    if (!isTransientSyncFailure(err)) {
      console.error(
        `[binarySync] GitHub sync retry ${retry} of ${total} for release ${tag} failed, and not a network failure; ` +
          `not retrying again: ${describeFetchFailure(err)}`,
      );
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        area: "binary_sync_github_retry",
      });
      return;
    }
    if (githubSyncRetryStopped) return;
    if (retry < total) {
      scheduleGithubSyncAttempt(retry + 1, err);
      return;
    }
    const totalMinutes = Math.round(GITHUB_SYNC_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) / 60_000);
    const register = tag === "latest"
      ? "POST /api/v1/agent-versions/sync-github"
      : `POST /api/v1/agent-versions/sync-github?version=${tag}`;
    console.error(
      `[binarySync] GitHub sync of release ${tag} still failing after ${total} retries over about ${totalMinutes} minutes ` +
        `(last error: ${describeFetchFailure(err)}). No agent binaries were registered for this release, so the fleet ` +
        `stays on the last successfully synced release. Check outbound HTTPS from this host to the release host, ` +
        `then register the release with ${register} or restart the API.`,
    );
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      area: "binary_sync_github_retry",
    });
  } finally {
    githubSyncRetryRunning = false;
  }
}

/** The BINARY_SOURCE=github half of syncBinaries(). */
async function syncBinariesFromGithub(pairedBinariesVersion: string | undefined): Promise<void> {
  if (pairedBinariesVersion) {
    await reportServerOnlyBoot(pairedBinariesVersion);
    return;
  }
  const pinnedTag = pinnedGithubReleaseTag();
  console.log(
    `[binarySync] BINARY_SOURCE=github, syncing from GitHub release ${pinnedTag ?? "latest"}`,
  );
  try {
    await syncFromGitHub(pinnedTag);
  } catch (err) {
    // Deliberately NOT falling back to /releases/latest: that would silently
    // move the fleet's promoted release to something the operator never
    // asked for. (Pre-#3499 it was worse still — the download redirect
    // stayed pinned to this version while isLatest moved, which is the
    // inverse of the #3742 checksum loop. The redirect now follows the
    // promoted row, so that particular mismatch is gone; the reason to
    // refuse the fallback is now intent, not divergence.)
    // Tell the operator what to do instead.
    // A transient failure says nothing about whether the release exists, so it
    // gets its own wording; boot retries it (scheduleGithubSyncRetry). A
    // read-only database says nothing about the release either: boot defers.
    if (pinnedTag && !isReadOnlySqlError(err)) {
      console.error(
        isTransientSyncFailure(err)
          ? pinnedReleaseNetworkFailureHint(pinnedTag, err)
          : unpublishedPinnedReleaseHint(pinnedTag, err),
      );
    }
    throw err;
  }
  // Safety net: with no pinned version syncFromGitHub() hits /releases/latest
  // which EXCLUDES pre-releases, so RC deploys (APP_VERSION=x.y.z-rc.N) would
  // otherwise never land in agent_versions. ensureCurrentVersionRegistered()
  // reads APP_VERSION and explicitly fetches that tag if it's missing.
  // It's idempotent and cheap for non-RC releases (early-returns on hit).
  await ensureCurrentVersionRegistered();
}

export async function syncBinaries(): Promise<void> {
  // Set only in server-only release images (see getPairedBinariesVersion);
  // undefined for every full-release image, which leaves this function's
  // behaviour exactly as it was before server-only releases existed.
  const pairedBinariesVersion = getPairedBinariesVersion();

  if (getBinarySource() === "github") {
    // #11741: a read-only refusal anywhere in this sync reaches the caller
    // (boot or a retry), which defers it, instead of being logged per upsert
    // and reading as done.
    const propagateBefore = propagateReadOnlyFailures;
    propagateReadOnlyFailures = true;
    try {
      await syncBinariesFromGithub(pairedBinariesVersion);
    } finally {
      propagateReadOnlyFailures = propagateBefore;
    }
    return;
  }

  const agentBinaryDir = binaryStoreDir("agent");
  const versionFile = process.env.BINARY_VERSION_FILE;
  const expectedVersion = pairedBinariesVersion ?? process.env.BREEZE_VERSION;

  // Read version from VERSION file if available
  let version = "unknown";
  if (versionFile) {
    try {
      version = (await readFile(versionFile, "utf-8")).trim();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[binarySync] Could not read version file: ${versionFile} (${msg})`,
      );
    }
  } else {
    console.warn(
      '[binarySync] BINARY_VERSION_FILE not set, using "unknown" as version',
    );
  }

  // #11731: on a read-only database, compare instead of re-registering. The
  // server-only (paired) path below writes nothing, so it is left alone.
  if (!pairedBinariesVersion && (await databaseIsReadOnly())) {
    await syncLocalBinariesReadOnly({ agentBinaryDir, version, expectedVersion });
    await syncBinaryDirsToS3(version);
    return;
  }

  // Detect stale binaries volume: if BREEZE_VERSION is set but doesn't match
  // the VERSION file from the binaries-init container, the volume wasn't refreshed.
  // Fall back to GitHub sync so agents get the correct binary via direct download.
  if (
    pairedBinariesVersion &&
    version !== "unknown" &&
    version !== pairedBinariesVersion
  ) {
    // Server-only image: the volume must hold the paired binaries release. No
    // GitHub fallback here — a server-only boot never writes agent_versions.
    const stale =
      `[binarySync] Stale binaries volume: server ${process.env.BREEZE_VERSION?.trim() || "unset"} ` +
      `pairs with binaries ${pairedBinariesVersion}; the volume has v${version}.`;
    if (getBinaryEdition() === "hosted") {
      throw new Error(
        `${stale} Set BREEZE_BINARIES_IMAGE_REF to the ${pairedBinariesVersion} hosted digest and recreate binaries-init.`,
      );
    }
    console.error(
      `${stale} Agents may be served the wrong binaries. Pull the binaries image for ${pairedBinariesVersion} ` +
        `and run: docker compose up -d --force-recreate binaries-init`,
    );
  } else if (
    !pairedBinariesVersion &&
    expectedVersion &&
    expectedVersion !== "latest" &&
    version !== "unknown" &&
    version !== expectedVersion
  ) {
    assertLocalGithubFallbackAllowed(
      `stale binaries volume: v${version} but BREEZE_VERSION=${expectedVersion}`,
    );
    console.warn(
      `[binarySync] Stale binaries volume detected: volume has v${version} but BREEZE_VERSION=${expectedVersion}. ` +
        `Falling back to GitHub release sync. To fix, run: docker compose up -d --force-recreate binaries-init`,
    );
    try {
      // Pinned to the redirect's version, not /releases/latest (#3742).
      await syncFromGitHub(pinnedGithubReleaseTag());
      return;
    } catch (err) {
      // Compound failure — stale binaries volume AND GitHub fallback failed.
      // Agents will be served the wrong binary, so this must be loud. Note the
      // fall-through is deliberate and unchanged: execution continues to local
      // registration and the stale volume is served. That is right for a
      // transient GitHub outage, but an SSRF refusal is NOT transient, so
      // describeFetchFailure names it and reportIfGuardRefusal escalates it
      // rather than letting it read as "GitHub 503".
      console.error(
        `[binarySync] Stale binaries volume + GitHub sync FAILED — agents will be served the wrong version: ${describeFetchFailure(err)}`,
      );
      reportIfGuardRefusal(err, "stale-volume-fallback");
    }
  }

  if (pairedBinariesVersion) {
    await reportServerOnlyBoot(pairedBinariesVersion);
    await syncBinaryDirsToS3(version);
    return;
  }

  // Official-manifest local registration (BYO signing edition follow-up): if
  // a release-artifact-manifest.json + .ed25519 pair is staged at the
  // binaries volume root, verify it up front so assets it covers register
  // against IT (raw manifest + official key ID) instead of a fresh
  // per-deployment re-sign. Absent files: unchanged self-host local-mode
  // behavior. Present but invalid: log + fall back UNLESS this is a hosted
  // deployment, where trusting an unverifiable local manifest is not an
  // option and sync fails outright instead of silently falling back.
  let officialManifest: { manifestBytes: Buffer; signatureBytes: Buffer } | null = null;
  const officialManifestPair = await loadOfficialLocalManifestPair(agentBinaryDir);
  if (officialManifestPair) {
    try {
      verifyReleaseArtifactManifestIntegrity(
        officialManifestPair.manifestBytes,
        officialManifestPair.signatureBytes,
      );
      officialManifest = officialManifestPair;
      console.log(
        "[binarySync] Verified official release-artifact-manifest.json in the binaries volume; registering the assets it covers against it instead of re-signing with the per-deployment key",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (getBinaryEdition() === "hosted") {
        throw new Error(
          `[binarySync] Official release manifest verification failed and BINARY_EDITION=hosted requires a valid manifest: ${msg}`,
        );
      }
      console.error(
        `[binarySync] Official release manifest found but failed verification, falling back to per-deployment re-signing: ${msg}`,
      );
    }
  }

  // Scan and register agent binaries in DB. The user-helper, watchdog, and
  // backup binaries ship in the same directory as their per-arch siblings and
  // are served by their matching component download routes.
  const binaries = await scanBinaryDir(agentBinaryDir);
  const userHelperBinaries = await scanBinaryDir(agentBinaryDir, "user-helper");
  const watchdogBinaries = await scanBinaryDir(agentBinaryDir, "watchdog");
  const backupBinaries = await scanBinaryDir(agentBinaryDir, "backup");
  const helperBinaryDir = binaryStoreDir("helper");
  const helperInstallers = await scanHelperInstallerDir(helperBinaryDir);

  if (binaries.length > 0) {
    const serverUrl =
      process.env.PUBLIC_APP_URL ||
      process.env.BREEZE_SERVER ||
      `http://localhost:${process.env.API_PORT || "3001"}`;

    // Sign every locally-registered manifest so /agent-versions/:v/download
    // returns 200 (the strict-signing check from #568 hard-rejects null
    // manifest fields). Key is generated lazily on first call and reused
    // across the loop. See docs/deploy/agent-update-trust-bootstrap.md.
    const { keyId } = await ensureActiveSigningKey();

    let coveredAgentFilenames = new Set<string>();
    // D4 (#3836): assets present in the official manifest but refused (policy)
    // or checksum-mismatched must be excluded from the registerLocalBinaries
    // fallback below too — that path has no distributability gate at all.
    let excludedAgentFilenames = new Set<string>();
    if (officialManifest) {
      const result = await registerFromOfficialManifest({
        binaries,
        component: "agent",
        version,
        manifestBytes: officialManifest.manifestBytes,
        signatureBytes: officialManifest.signatureBytes,
        downloadUrlFor: (osParam, arch) =>
          `${serverUrl}/api/v1/agents/download/${osParam}/${arch}`,
      });
      coveredAgentFilenames = result.registeredFilenames;
      excludedAgentFilenames = result.excludedFilenames;
      if (coveredAgentFilenames.size > 0) {
        console.log(
          `[binarySync] Registered ${coveredAgentFilenames.size} agent binaries from the official release manifest (version: ${version})`,
        );
      }
    }

    const remainingAgentBinaries = binaries.filter(
      (b) => !coveredAgentFilenames.has(b.filename) && !excludedAgentFilenames.has(b.filename),
    );
    if (remainingAgentBinaries.length > 0) {
      await registerLocalBinaries({
        binaries: remainingAgentBinaries,
        component: "agent",
        version,
        keyId,
        downloadUrlFor: (osParam, arch) =>
          `${serverUrl}/api/v1/agents/download/${osParam}/${arch}`,
      });

      console.log(
        `[binarySync] Registered ${remainingAgentBinaries.length} agent binaries via per-deployment re-signing (version: ${version})`,
      );
    }

    // #4682: register the Windows user-helper in local mode too. GitHub mode
    // already registers this companion component, but local deployments only
    // scanned agent/watchdog/backup binaries and therefore never created the
    // agent_versions row that heartbeat's verified updater resolves.
    if (userHelperBinaries.length > 0) {
      try {
        let coveredUserHelperFilenames = new Set<string>();
        let excludedUserHelperFilenames = new Set<string>();
        if (officialManifest) {
          const result = await registerFromOfficialManifest({
            binaries: userHelperBinaries,
            component: "user-helper",
            version,
            manifestBytes: officialManifest.manifestBytes,
            signatureBytes: officialManifest.signatureBytes,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/user-helper/${osParam}/${arch}`,
          });
          coveredUserHelperFilenames = result.registeredFilenames;
          excludedUserHelperFilenames = result.excludedFilenames;
          if (coveredUserHelperFilenames.size > 0) {
            console.log(
              `[binarySync] Registered ${coveredUserHelperFilenames.size} user-helper binaries from the official release manifest (version: ${version})`,
            );
          }
        }
        const remainingUserHelperBinaries = userHelperBinaries.filter(
          (b) =>
            !coveredUserHelperFilenames.has(b.filename) &&
            !excludedUserHelperFilenames.has(b.filename),
        );
        if (remainingUserHelperBinaries.length > 0) {
          await registerLocalBinaries({
            binaries: remainingUserHelperBinaries,
            component: "user-helper",
            version,
            keyId,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/user-helper/${osParam}/${arch}`,
          });
          console.log(
            `[binarySync] Registered ${remainingUserHelperBinaries.length} user-helper binaries via per-deployment re-signing (version: ${version})`,
          );
        }
      } catch (err) {
        rethrowReadOnlyDuringRetry(err);
        console.error(
          `[binarySync] Failed to register local user-helper binaries — interactive-session helper auto-update unavailable: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    // #6872: register the Breeze Assist helper installers in local mode.
    // GitHub mode already registers component=helper (HELPER_TARGETS); local
    // mode never did, so hosted deployments (BINARY_SOURCE=local) never
    // produced the row that heartbeat's helperUpgradeTo bootstrap resolves.
    // Same two tiers as user-helper: official manifest first, then
    // per-deployment re-signing for whatever the manifest does not cover —
    // never for an asset the manifest refused (D4, #3836).
    if (helperInstallers.length > 0) {
      try {
        let coveredHelperFilenames = new Set<string>();
        let excludedHelperFilenames = new Set<string>();
        if (officialManifest) {
          const result = await registerFromOfficialManifest({
            binaries: helperInstallers,
            component: "helper",
            version,
            manifestBytes: officialManifest.manifestBytes,
            signatureBytes: officialManifest.signatureBytes,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/helper/${osParam}/${arch}`,
          });
          coveredHelperFilenames = result.registeredFilenames;
          excludedHelperFilenames = result.excludedFilenames;
          if (coveredHelperFilenames.size > 0) {
            console.log(
              `[binarySync] Registered ${coveredHelperFilenames.size} helper installers from the official release manifest (version: ${version})`,
            );
          }
        }
        const remainingHelperInstallers = helperInstallers.filter(
          (b) =>
            !coveredHelperFilenames.has(b.filename) &&
            !excludedHelperFilenames.has(b.filename),
        );
        if (remainingHelperInstallers.length > 0) {
          await registerLocalBinaries({
            binaries: remainingHelperInstallers,
            component: "helper",
            version,
            keyId,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/helper/${osParam}/${arch}`,
          });
          console.log(
            `[binarySync] Registered ${remainingHelperInstallers.length} helper installer targets via per-deployment re-signing (version: ${version})`,
          );
        }
      } catch (err) {
        rethrowReadOnlyDuringRetry(err);
        console.error(
          `[binarySync] Failed to register local helper installers — Breeze Assist install/upgrade unavailable: ${err instanceof Error ? err.message : err}`,
        );
      }
    } else {
      // scanHelperInstallerDir already warns (and returns []) when the
      // directory itself is missing — only warn again here when the
      // directory exists but holds none of the HELPER_TARGETS installers, so
      // a genuinely empty deployment doesn't go silent about Assist being
      // unavailable while also avoiding a double warning for the missing-dir
      // case.
      let helperDirExists = true;
      try {
        await readdir(helperBinaryDir);
      } catch {
        helperDirExists = false;
      }
      if (helperDirExists) {
        console.warn(
          `[binarySync] No helper installers found in ${helperBinaryDir} — Breeze Assist install/upgrade unavailable on this deployment`,
        );
      }
    }

    // #1802: register the watchdog component too, so self-hosters on
    // BINARY_SOURCE=local get watchdog auto-update (heartbeat.ts watchdogUpgradeTo
    // + the agent's handleWatchdogUpgrade). Previously only syncFromGitHub did
    // this, leaving local watchdogs frozen at install-time version.
    if (watchdogBinaries.length > 0) {
      // Isolate watchdog registration so a watchdog-only failure (e.g. signing)
      // doesn't abort the rest of syncBinaries after the agent already
      // registered — mirrors the GitHub path's per-component try/catch.
      try {
        let coveredWatchdogFilenames = new Set<string>();
        // D4 (#3836): same exclusion as the agent loop above — a
        // policy-refused or checksum-mismatched watchdog asset must not fall
        // through to registerLocalBinaries either.
        let excludedWatchdogFilenames = new Set<string>();
        if (officialManifest) {
          const result = await registerFromOfficialManifest({
            binaries: watchdogBinaries,
            component: "watchdog",
            version,
            manifestBytes: officialManifest.manifestBytes,
            signatureBytes: officialManifest.signatureBytes,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/watchdog/${osParam}/${arch}`,
          });
          coveredWatchdogFilenames = result.registeredFilenames;
          excludedWatchdogFilenames = result.excludedFilenames;
        }
        const remainingWatchdogBinaries = watchdogBinaries.filter(
          (b) =>
            !coveredWatchdogFilenames.has(b.filename) &&
            !excludedWatchdogFilenames.has(b.filename),
        );
        if (remainingWatchdogBinaries.length > 0) {
          await registerLocalBinaries({
            binaries: remainingWatchdogBinaries,
            component: "watchdog",
            version,
            keyId,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/watchdog/${osParam}/${arch}`,
          });
        }
        // Report what was actually registered, per tier — a manifest-refused
        // watchdog asset is dropped from both, so the scanned count can overstate.
        if (coveredWatchdogFilenames.size > 0) {
          console.log(
            `[binarySync] Registered ${coveredWatchdogFilenames.size} watchdog binaries from the official release manifest (version: ${version})`,
          );
        }
        if (remainingWatchdogBinaries.length > 0) {
          console.log(
            `[binarySync] Registered ${remainingWatchdogBinaries.length} watchdog binaries via per-deployment re-signing (version: ${version})`,
          );
        }
        if (coveredWatchdogFilenames.size === 0 && remainingWatchdogBinaries.length === 0) {
          console.warn(
            `[binarySync] No watchdog binaries registered — ${excludedWatchdogFilenames.size} excluded (refused by the official release manifest policy or checksum check; see the refusal lines above), watchdog auto-update unavailable on this deploy (version: ${version})`,
          );
        }
      } catch (err) {
        rethrowReadOnlyDuringRetry(err);
        console.error(
          `[binarySync] Failed to register local watchdog binaries — watchdog auto-update unavailable: ${err instanceof Error ? err.message : err}`,
        );
      }
    } else {
      console.warn(
        "[binarySync] No local watchdog binaries found — watchdog auto-update unavailable on this self-hosted deploy",
      );
    }

    // Register the backup component too, mirroring the watchdog registration
    // above — same per-component try/catch isolation so a backup-only failure
    // (e.g. signing) doesn't abort the agent/watchdog registration that already
    // succeeded, and the same two tiers (#11297): official manifest first,
    // per-deployment re-signing only for what the manifest does not cover.
    // Backup used to skip the manifest tier entirely, so an agent that trusts
    // only the official key refused the backup artifact — and the agent
    // requires a matching backup artifact before it upgrades itself.
    if (backupBinaries.length > 0) {
      try {
        let coveredBackupFilenames = new Set<string>();
        // D4 (#3836): a policy-refused or checksum-mismatched backup asset
        // must not fall through to registerLocalBinaries either.
        let excludedBackupFilenames = new Set<string>();
        if (officialManifest) {
          const result = await registerFromOfficialManifest({
            binaries: backupBinaries,
            component: "backup",
            version,
            manifestBytes: officialManifest.manifestBytes,
            signatureBytes: officialManifest.signatureBytes,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/backup/${osParam}/${arch}`,
          });
          coveredBackupFilenames = result.registeredFilenames;
          excludedBackupFilenames = result.excludedFilenames;
        }
        const remainingBackupBinaries = backupBinaries.filter(
          (b) =>
            !coveredBackupFilenames.has(b.filename) &&
            !excludedBackupFilenames.has(b.filename),
        );
        if (remainingBackupBinaries.length > 0) {
          await registerLocalBinaries({
            binaries: remainingBackupBinaries,
            component: "backup",
            version,
            keyId,
            downloadUrlFor: (osParam, arch) =>
              `${serverUrl}/api/v1/agents/download/backup/${osParam}/${arch}`,
          });
        }
        // Report what was actually registered, per tier — a manifest-refused
        // backup asset is dropped from both, so the scanned count can overstate.
        if (coveredBackupFilenames.size > 0) {
          console.log(
            `[binarySync] Registered ${coveredBackupFilenames.size} backup binaries from the official release manifest (version: ${version})`,
          );
        }
        if (remainingBackupBinaries.length > 0) {
          console.log(
            `[binarySync] Registered ${remainingBackupBinaries.length} backup binaries via per-deployment re-signing (version: ${version})`,
          );
        }
        if (coveredBackupFilenames.size === 0 && remainingBackupBinaries.length === 0) {
          console.warn(
            "[binarySync] Every local backup binary was refused by the official release manifest — breeze-backup auto-update unavailable on this deploy",
          );
        }
      } catch (err) {
        rethrowReadOnlyDuringRetry(err);
        console.error(
          `[binarySync] Failed to register local backup binaries — breeze-backup auto-update unavailable: ${err instanceof Error ? err.message : err}`,
        );
      }
    } else {
      console.warn(
        "[binarySync] No local backup binaries found — breeze-backup auto-update unavailable on this self-hosted deploy",
      );
    }
  } else {
    assertLocalGithubFallbackAllowed(
      `no local agent binaries found in ${agentBinaryDir}`,
    );
    console.log(
      "[binarySync] No local agent binaries found, falling back to GitHub sync",
    );
    // Pinned to the redirect's version, not /releases/latest (#3742). Logged
    // rather than thrown, matching the stale-volume fallback above: in local
    // mode a sync failure is fatal at boot (index.ts), and an unpublished
    // pin must not take the whole API down with it.
    const pinnedTag = pinnedGithubReleaseTag();
    try {
      await syncFromGitHub(pinnedTag);
    } catch (err) {
      console.error(
        pinnedTag
          ? unpublishedPinnedReleaseHint(pinnedTag, err)
          : `[binarySync] No local binaries + GitHub sync FAILED — no agent binaries are registered: ${describeFetchFailure(err)}`,
      );
      reportIfGuardRefusal(err, "no-local-binaries-fallback");
    }
  }

  // Verify the current version is registered — catches stale volumes and missed syncs.
  // This is the safety net for self-hosted deployments where binaries-init may not refresh.
  await ensureCurrentVersionRegistered();

  // Sync to S3 if configured (runs regardless of whether agent binaries were found)
  await syncBinaryDirsToS3(version);
}

/**
 * Sync latest release from GitHub Releases API.
 * Called automatically on startup when BINARY_SOURCE=github or when no
 * local binaries are found. Also used by the POST /sync-github route.
 */
export async function syncFromGitHub(
  requestedVersion?: string,
): Promise<{ version: string; synced: string[]; failed: string[] }> {
  return syncFromGitHubRelease(requestedVersion, null);
}

/**
 * `follow` is set only on the single hop from a verified server-only release to
 * the full release whose binaries it carries: the hop target must verify under
 * its own tag, be a FULL release, and have been built from the source commit
 * the server-only manifest names. A second hop is never taken.
 */
async function syncFromGitHubRelease(
  requestedVersion: string | undefined,
  follow: { from: string; expectedSourceCommit: string } | null,
): Promise<{ version: string; synced: string[]; failed: string[] }> {
  const ghUrl = requestedVersion
    ? `${getReleaseSourceApiBase()}/releases/tags/${requestedVersion}`
    : `${getReleaseSourceApiBase()}/releases/latest`;

  // Authenticate the API call when a token is available. Unauthenticated
  // requests are capped at 60/hour per IP — fine for prod droplets where
  // binarySync runs once at boot, but breaks shared-IP environments like
  // CI runners. Operators behind NAT with multiple deployments may also
  // benefit. Token is opt-in via env; no breaking change for existing
  // deployments. Accepts both GITHUB_TOKEN (used by GitHub Actions) and
  // GH_TOKEN (used by the gh CLI).
  const ghToken =
    process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  const ghHeaders: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "breeze-api",
  };
  if (ghToken) {
    ghHeaders.Authorization = `Bearer ${ghToken}`;
  }

  // ghHeaders may carry `Authorization: Bearer <GITHUB_TOKEN>`; the guarded
  // helper drops credential headers on a cross-origin hop. To be precise about
  // what that is and isn't worth: it is NOT a leak this fixes. undici already
  // implements the fetch spec's step 13 and deletes authorization/cookie/host
  // on a cross-origin redirect, so bare `fetch` did not walk the token either.
  // The real win at this site is the per-hop DNS resolution and IP pinning
  // below; the header handling merely keeps parity.
  const ghResp = await safeFetchFollowingRedirects(ghUrl, {
    headers: ghHeaders,
    maxBytes: MAX_RELEASE_API_JSON_BYTES,
    timeoutMs: RELEASE_FETCH_TIMEOUT_MS,
  });
  if (!ghResp.ok) {
    throw new Error(`GitHub API error: ${ghResp.status}`);
  }

  const release = (await ghResp.json()) as {
    tag_name: string;
    body?: string;
    assets: GitHubReleaseAsset[];
  };

  // A sync that asked for a specific tag (the pinned boot release, the
  // current-version safety net, the admin route's ?version=, or the hop from a
  // server-only release) registers exactly that tag or nothing. The manifest
  // is verified against whatever tag came back, so without this a response for
  // a different, older release would verify, register and, under
  // AGENT_AUTO_PROMOTE, promote it: a fleet downgrade. GitHub's tags endpoint
  // matches exactly, so a genuine response always passes.
  if (requestedVersion && release.tag_name !== requestedVersion) {
    throw new Error(
      follow
        ? `Asked GitHub for binaries release ${requestedVersion} (named by server-only release ${follow.from}) but got ${release.tag_name}`
        : `Asked GitHub for release ${requestedVersion} but got ${release.tag_name}; refusing to register it`,
    );
  }

  const version = release.tag_name.replace(/^v/, "");
  const trustedManifest = await fetchTrustedReleaseManifest(release.assets);

  // Server-only releases. releaseKind/binariesRelease are read ONLY from a
  // manifest whose signature, repository and release identity have verified —
  // an unverified manifest (non-production, no trust root) is never followed.
  // Full releases fall straight through, unchanged.
  if (trustedManifest) {
    const identity = verifyReleaseArtifactManifestIdentity({
      manifestBytes: trustedManifest.manifestBytes,
      signatureBytes: trustedManifest.signatureBytes,
      expectedRepository: getReleaseSourceRepository(),
      expectedRelease: release.tag_name,
    });
    if (follow) {
      // The tag itself was checked above (follow always names requestedVersion).
      if (identity.releaseKind !== "full") {
        throw new Error(
          `Binaries release ${release.tag_name} (named by server-only release ${follow.from}) is not a full release — refusing chained server-only releases`,
        );
      }
      if (identity.sourceCommit !== follow.expectedSourceCommit) {
        throw new Error(
          `Binaries release ${release.tag_name} source commit mismatch: server-only release ${follow.from} names ${follow.expectedSourceCommit}, the ${release.tag_name} manifest has ${identity.sourceCommit ?? "none"}`,
        );
      }
    } else if (identity.releaseKind === "server-only") {
      const binariesRelease = identity.binariesRelease as string;
      if (requestedVersion) {
        throw new ServerOnlyReleaseError(release.tag_name, binariesRelease);
      }
      console.log(
        `[binarySync] ${release.tag_name} is a server-only release; syncing the agent binaries it carries from ${binariesRelease}`,
      );
      return syncFromGitHubRelease(binariesRelease, {
        from: release.tag_name,
        expectedSourceCommit: identity.binariesSourceCommit as string,
      });
    }
  } else if (follow) {
    // Unreachable in practice (the release we are following from verified, so
    // a trust root is configured), but never register an unverified hop.
    throw new Error(
      `Binaries release ${release.tag_name} (named by server-only release ${follow.from}) has no verifiable release manifest`,
    );
  }

  const fallbackChecksums = trustedManifest
    ? null
    : await parseChecksumsFallback(release.assets);

  // ------------------------------------------------------------------
  // Phase 1 — RESOLVE. Verify, trust-check and deployment-sign every asset
  // before touching the database.
  //
  // Everything in this phase throws on failure, aborting the whole sync. That
  // is deliberate: a manifest that fails signature verification, an asset whose
  // platformTrust contradicts its name, or an undecryptable deployment signing
  // key are all deployment-wide faults, not per-target ones. Resolving up front
  // means such a fault cannot leave agent_versions half-updated — which
  // previously it did, and asymmetrically: AGENT_TARGETS ends with
  // windows/amd64, so a bad Windows asset committed and PROMOTED all four
  // linux/darwin agents and then aborted before the helper, user-helper and
  // watchdog loops ran at all, freezing watchdogs against upgraded agents.
  // ------------------------------------------------------------------
  const componentTargets: {
    component: string;
    targets: readonly { goos: string; goarch: string; assetName?: string }[];
  }[] = [
    { component: "agent", targets: AGENT_TARGETS },
    { component: "helper", targets: HELPER_TARGETS },
    { component: "user-helper", targets: USER_HELPER_TARGETS },
    { component: "watchdog", targets: WATCHDOG_TARGETS },
    // breeze-backup is resolved and deployment-signed here like every other
    // component. It used to be a separate loop after the commit phase that
    // skipped applyDeploymentSigning, so on an overridden release repository
    // its row kept the self-hoster's raw release manifest under the official
    // key ID. Agents bind that ID to the embedded official key and refused
    // every breeze-backup download, so the backup helper never followed agent
    // upgrades (#11028). A release that predates the backup asset simply
    // contributes no plan entries (the `!asset` skip below).
    { component: "backup", targets: BACKUP_TARGETS },
  ];

  const plan: {
    component: string;
    platform: string;
    arch: string;
    downloadUrl: string;
    signedMetadata: UpsertMetadata;
  }[] = [];

  for (const { component, targets } of componentTargets) {
    for (const target of targets) {
      const suffix = target.goos === "windows" ? ".exe" : "";
      const assetName =
        target.assetName ??
        `breeze-${component}-${target.goos}-${target.goarch}${suffix}`;
      const asset = release.assets.find((a) => a.name === assetName);
      // Legitimate "this release predates that artifact" case — stay silent.
      if (!asset) continue;

      const metadata = await getReleaseAssetMetadata({
        asset,
        trustedManifest,
        fallbackChecksums,
        releaseTag: release.tag_name,
      });
      if (!metadata) {
        // Different from `!asset`: the asset IS in the release but its checksum
        // could not be resolved from the trusted manifest or the fallback
        // checksums file. An unexpected inconsistency the on-call should see.
        console.warn(
          `[binarySync] Missing metadata for ${component} asset (release=${release.tag_name}, asset=${assetName}, component=${component}); skipping`,
        );
        continue;
      }

      const platform = GH_PLATFORM_MAP[target.goos];
      if (!platform) continue;

      plan.push({
        component,
        platform,
        arch: target.goarch,
        downloadUrl: asset.browser_download_url,
        signedMetadata: await applyDeploymentSigning({
          metadata,
          version,
          component,
          platform,
          arch: target.goarch,
          downloadUrl: asset.browser_download_url,
        }),
      });
    }
  }

  // ------------------------------------------------------------------
  // Phase 2 — COMMIT. Only database writes remain, so a failure here is a
  // transient/storage fault rather than a trust one. Keep going so one bad
  // upsert does not strand every other component, but record failures and
  // raise at the end: returning HTTP 200 with `synced: []` let a fully failed
  // sync read as success while the fleet silently stayed on the old version.
  // ------------------------------------------------------------------
  const synced: string[] = [];
  const failures: string[] = [];

  for (const entry of plan) {
    const label = `${entry.component}:${entry.platform}/${entry.arch}`;
    try {
      await upsertVersion(
        version,
        entry.platform,
        entry.arch,
        entry.component,
        entry.downloadUrl,
        entry.signedMetadata,
        release.body,
      );
      synced.push(label);
    } catch (err) {
      rethrowReadOnlyDuringRetry(err);
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[binarySync] Failed to upsert ${entry.component} version for ${entry.platform}/${entry.arch}:`,
        message,
      );
      failures.push(`${label} (${message})`);
    }
  }

  // Registering NOTHING while reporting success is the failure that matters:
  // the caller (POST /agent-versions/sync-github) answered 200 with an empty
  // `synced`, so a deployment-wide fault read as a successful sync while the
  // fleet silently stayed on its previous version. A PARTIAL failure keeps the
  // per-component isolation #816 relies on (a user-helper upsert failing must
  // not block the agent) — but it is now reported rather than only logged.
  if (synced.length === 0 && plan.length > 0) {
    throw new Error(
      `GitHub sync registered 0 of ${plan.length} binaries for ${version}: ${failures.join("; ")}`,
    );
  }

  console.log(
    `[binarySync] GitHub sync: registered ${synced.length} binaries (version: ${version})`,
  );
  return { version, synced, failed: failures };
}

type VersionRegistrationState = {
  agentRows: {
    platform: string;
    architecture: string;
    isLatest: boolean;
    edition: string;
  }[];
  hasAgent: boolean;
  hasBackup: boolean;
};

/**
 * Which agent_versions rows exist for `version`. "Complete" (the predicate the
 * boot safety net and the server-only skip share) = at least one agent row and
 * its version-slaved backup companion.
 *
 * #6098: own short system-scoped context around the read — callers run
 * unconditionally at boot, so this must not depend on (or need) an ambient
 * context from its caller.
 */
async function getVersionRegistrationState(
  version: string,
): Promise<VersionRegistrationState> {
  const existingRows = await withSystemDbAccessContext(() =>
    db
      .select({
        component: agentVersions.component,
        platform: agentVersions.platform,
        architecture: agentVersions.architecture,
        isLatest: agentVersions.isLatest,
        // Selected because (version, platform, architecture, component,
        // edition) is the unique key — the same platform/arch can carry both a
        // self-host and a hosted agent row, and the backup row must mirror the
        // isLatest of its OWN edition's sibling, not whichever came back first.
        edition: agentVersions.edition,
      })
      .from(agentVersions)
      .where(
        and(
          eq(agentVersions.version, version),
          inArray(agentVersions.component, ["agent", "backup"]),
        ),
      ),
  );
  const agentRows = existingRows.filter((r) => r.component === "agent");
  return {
    agentRows,
    hasAgent: agentRows.length > 0,
    hasBackup: existingRows.some((r) => r.component === "backup"),
  };
}

function isVersionRegistrationComplete(state: VersionRegistrationState): boolean {
  return state.hasAgent && state.hasBackup;
}

/**
 * Safety net: verify the agentVersions table has entries for the current
 * API version. If not, sync from GitHub. This catches stale Docker volumes,
 * missed CI syncs, and fresh deployments where binaries-init didn't run.
 * Full-release boots only: a server-only boot returns from syncBinaries()
 * before reaching this (it never writes agent_versions).
 */
async function ensureCurrentVersionRegistered(): Promise<void> {
  const currentVersion = (
    process.env.APP_VERSION ||
    process.env.BREEZE_VERSION ||
    ""
  ).replace(/^v/, "");
  if (
    !currentVersion ||
    currentVersion === "dev" ||
    currentVersion === "latest"
  )
    return;

  try {
    // Check both the agent row AND its version-slaved backup companion.
    // A server that registered agent rows for this version before backup
    // component support shipped would otherwise never backfill the backup
    // row — the old check only looked at component="agent" and returned
    // early, leaving breeze-backup permanently unregistered for that version.
    const state = await getVersionRegistrationState(currentVersion);
    const { agentRows, hasAgent, hasBackup } = state;

    if (isVersionRegistrationComplete(state)) return; // Already registered

    if (hasAgent && !hasBackup) {
      // The agent row is already registered for this version — running the
      // FULL syncFromGitHub just to backfill the (possibly nonexistent)
      // backup row is not acceptable: with AGENT_AUTO_PROMOTE default true
      // it re-stamps isLatest on every component (silently reverting manual
      // fleet promotions), and its onConflictDoUpdate overwrites
      // locally-registered rows' downloadUrl/checksum with github.com
      // values on BINARY_SOURCE=local deploys. Do a narrow backup-only
      // backfill instead: one GitHub release fetch, touching only
      // component=backup rows for this version.
      //
      // Subject to the same hosted fail-closed rule as the !hasAgent fallback
      // below — this branch also reaches the public GitHub release from local
      // mode, so exempting it would let a hosted deployment register a
      // self-host backup binary through the side door. Logged and skipped
      // rather than thrown, matching that branch: the whole function is a
      // best-effort safety net that must never crash boot.
      if (getBinarySource() === "local" && getBinaryEdition() === "hosted") {
        console.error(
          `[binarySync] Backup rows missing for version ${currentVersion} and BINARY_EDITION=hosted refuses to fall back to the public GitHub release from local mode. Stage breeze-backup in the local binaries volume instead.`,
        );
        return;
      }
      await backfillBackupRowsForVersion(currentVersion, agentRows);
      return;
    }

    // This safety net runs after BOTH sync modes. In github mode, syncing the
    // current version from GitHub is the primary path, not a fallback — leave
    // it alone. In local mode it IS a fallback (local scan didn't produce the
    // running version), so it's subject to the same hosted-edition fail-closed
    // rule as the other local-mode fallbacks above. Unlike those, this
    // function is a best-effort safety net by design (never crashes boot), so
    // mirror that here: log and skip rather than throw.
    if (getBinarySource() === "local" && getBinaryEdition() === "hosted") {
      console.error(
        `[binarySync] Version ${currentVersion} not found in agentVersions and BINARY_EDITION=hosted refuses to fall back to the public GitHub release from local mode. Register it via the local binaries volume instead.`,
      );
      return;
    }

    console.log(
      `[binarySync] Version ${currentVersion} not found in agentVersions, syncing from GitHub`,
    );
    const result = await syncFromGitHub(`v${currentVersion}`);
    console.log(
      `[binarySync] Auto-synced ${result.synced.length} binaries for v${currentVersion}`,
    );
  } catch (err) {
    rethrowReadOnlyDuringRetry(err);
    // ensureCurrentVersionRegistered is the safety net for the agent_versions
    // table — if it fails, agents trying to download the currently-running
    // version 404. This catch also swallows everything thrown by
    // backfillBackupRowsForVersion, which is the ONLY caller path to that
    // function's outbound fetch — so without reportIfGuardRefusal an SSRF
    // refusal there would produce one boot-time log line and no alert at all.
    console.error(
      `[binarySync] Failed to auto-sync version ${currentVersion} from GitHub:`,
      describeFetchFailure(err),
    );
    reportIfGuardRefusal(err, "ensure-current-version-registered");
  }
}

/**
 * Narrow companion to ensureCurrentVersionRegistered's hasAgent && !hasBackup
 * branch: registers ONLY component=backup rows for currentVersion, without
 * running the full syncFromGitHub (which re-stamps isLatest on every
 * component under AGENT_AUTO_PROMOTE and overwrites locally-registered rows'
 * downloadUrl/checksum). Fetches the single GitHub release tagged for this
 * version and upserts backup rows whose isLatest mirrors the sibling agent
 * row for the same (platform, architecture) — never the auto-promote demote
 * logic, and no non-backup row is touched. If the release predates
 * breeze-backup, or has no matching assets, logs once and returns; the next
 * boot may retry (one cheap GitHub release fetch per boot is acceptable).
 */
async function backfillBackupRowsForVersion(
  currentVersion: string,
  agentRows: {
    platform: string;
    architecture: string;
    isLatest: boolean;
    edition: string;
  }[],
): Promise<void> {
  // Same resolved release source as the main sync path (line ~853), not a
  // hardcoded api.github.com/<GITHUB_REPO> — a deployment that overrides its
  // release repository must have its backup rows backfilled from THAT repo,
  // not from the upstream one.
  const ghUrl = `${getReleaseSourceApiBase()}/releases/tags/v${currentVersion}`;
  const ghToken =
    process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  const ghHeaders: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "breeze-api",
  };
  if (ghToken) {
    ghHeaders.Authorization = `Bearer ${ghToken}`;
  }

  // ghHeaders may carry `Authorization: Bearer <GITHUB_TOKEN>`; the guarded
  // helper drops credential headers on a cross-origin hop. To be precise about
  // what that is and isn't worth: it is NOT a leak this fixes. undici already
  // implements the fetch spec's step 13 and deletes authorization/cookie/host
  // on a cross-origin redirect, so bare `fetch` did not walk the token either.
  // The real win at this site is the per-hop DNS resolution and IP pinning
  // below; the header handling merely keeps parity.
  const ghResp = await safeFetchFollowingRedirects(ghUrl, {
    headers: ghHeaders,
    maxBytes: MAX_RELEASE_API_JSON_BYTES,
    timeoutMs: RELEASE_FETCH_TIMEOUT_MS,
  });
  if (!ghResp.ok) {
    throw new Error(`GitHub API error: ${ghResp.status}`);
  }

  const release = (await ghResp.json()) as {
    tag_name: string;
    body?: string;
    assets: GitHubReleaseAsset[];
  };

  // The manifest below is verified against release.tag_name, but every row
  // this function writes is labelled currentVersion, and on an overridden
  // repository the deployment key signs a manifest that says
  // `version: currentVersion`. Agents check only that signed version. A
  // response for any other tag would therefore get an older backup's checksum
  // signed as the current version (a downgrade), so refuse it before
  // verifying, signing or writing anything. Same tag form as
  // pinnedGithubReleaseTag: currentVersion is already v-stripped, and an RC
  // suffix must match exactly.
  const expectedTag = `v${currentVersion}`;
  if (release.tag_name !== expectedTag) {
    throw new Error(
      `Asked GitHub for release ${expectedTag} to backfill backup rows but got ${release.tag_name}; refusing to register another release's backup binaries as ${currentVersion}`,
    );
  }

  const trustedManifest = await fetchTrustedReleaseManifest(release.assets);
  const fallbackChecksums = trustedManifest
    ? null
    : await parseChecksumsFallback(release.assets);

  let backfilled = 0;
  for (const target of BACKUP_TARGETS) {
    const suffix = target.goos === "windows" ? ".exe" : "";
    const assetName = `breeze-backup-${target.goos}-${target.goarch}${suffix}`;
    const asset = release.assets.find((a) => a.name === assetName);
    if (!asset) continue;
    const metadata = await getReleaseAssetMetadata({
      asset,
      trustedManifest,
      fallbackChecksums,
      releaseTag: release.tag_name,
    });
    if (!metadata) {
      console.warn(
        `[binarySync] Missing metadata for backup asset (release=${release.tag_name}, asset=${assetName}, component=backup); skipping`,
      );
      continue;
    }
    const platform = GH_PLATFORM_MAP[target.goos];
    if (!platform) continue;

    // Mirror the sibling agent row's isLatest for this (platform,
    // architecture) instead of running upsertVersion's auto-promote
    // demote/insert logic — this backfill must never flip another row's
    // isLatest or touch a non-backup component.
    // Matched on edition too: a row of a different edition is a different row
    // under the unique key, so mirroring its isLatest would promote this backup
    // row off an unrelated sibling's state.
    const siblingAgentRow = agentRows.find(
      (r) =>
        r.platform === platform &&
        r.architecture === target.goarch &&
        r.edition === metadata.edition,
    );
    const isLatest = siblingAgentRow?.isLatest ?? false;

    // Deployment-sign BEFORE the per-target catch below, same as the main
    // sync: on an overridden release repository the raw manifest is signed by
    // the self-hoster's release key, which agents do not trust under the
    // official key ID (#11028). A signing failure is deployment-wide and must
    // not be swallowed as one target's upsert failure; it propagates to
    // ensureCurrentVersionRegistered's catch, which logs it.
    const signedMetadata = await applyDeploymentSigning({
      metadata,
      version: currentVersion,
      component: "backup",
      platform,
      arch: target.goarch,
      downloadUrl: asset.browser_download_url,
    });

    try {
      await upsertBackupVersionExplicit(
        currentVersion,
        platform,
        target.goarch,
        asset.browser_download_url,
        signedMetadata,
        release.body,
        isLatest,
      );
      backfilled++;
    } catch (err) {
      console.error(
        `[binarySync] Failed to backfill backup version for ${platform}/${target.goarch}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (backfilled === 0) {
    console.log(
      `[binarySync] release v${currentVersion} has no breeze-backup assets; backup auto-update unavailable for this version`,
    );
  }
}

// Transaction ensures atomicity: without it, concurrent upserts could leave
// multiple rows with isLatest=true for the same platform/arch/component tuple,
// causing heartbeat queries to return stale versions.
type UpsertMetadata = {
  checksum: string;
  size: number;
  releaseManifest?: string;
  manifestSignature?: string;
  signingKeyId?: string;
  edition: string;
  /** #12169: the asset's minimum OS from the signed manifest; null = none recorded. */
  minOs: string | null;
};

// #12169: on re-registration, take the manifest's floor when it has one and
// keep the stored floor when it does not, so a re-sync from a source without
// minOs (checksums fallback, a pre-threshold manifest) never erases a known
// floor and silently ungates Macs.
// Built per call, not at module load: suites that mock db/schema without
// agentVersions still import this module (devices routes import it).
const keepKnownMinOs = () => sql`COALESCE(excluded.min_os_version, ${agentVersions.minOsVersion})`;

// Spec 3b: when syncing from an OVERRIDDEN repository, the release manifest is
// signed by the self-hoster's release key, which agents do not (and must not
// need to) trust. Re-sign a NORMALIZED per-asset update manifest — the exact
// shape registerLocalBinaries produces — with the per-deployment key and stamp
// the deploy-* key ID, so agents verify against their TOFU-pinned deployment
// key with zero agent-side changes.
//
// For the official repository this is a pass-through: that path must stay
// byte-identical (raw release manifest + "release-artifact-manifest-ed25519",
// which agents bind to the embedded official key). The checksums.txt fallback
// path (no releaseManifest, non-production only) is also passed through — there
// is no verified manifest to normalize.
async function applyDeploymentSigning(args: {
  metadata: UpsertMetadata;
  version: string;
  component: string;
  platform: string;
  arch: string;
  downloadUrl: string;
}): Promise<UpsertMetadata> {
  const { metadata } = args;
  if (isOfficialReleaseSource() || !metadata.releaseManifest) {
    return metadata;
  }

  const { keyId } = await ensureActiveSigningKey();
  const releaseManifest = JSON.stringify({
    version: args.version,
    component: args.component,
    platform: args.platform,
    arch: args.arch,
    url: args.downloadUrl,
    checksum: metadata.checksum,
    size: metadata.size,
  });
  const manifestSignature = await signManifest(releaseManifest);
  return {
    checksum: metadata.checksum,
    size: metadata.size,
    releaseManifest,
    manifestSignature,
    signingKeyId: keyId,
    edition: metadata.edition,
    minOs: metadata.minOs,
  };
}

// `signedMetadata` is produced by applyDeploymentSigning BEFORE this is called.
// Do not move that call in here: every caller wraps upsertVersion in a
// log-and-continue catch (a DB upsert failing for one target should not strand
// the rest), and re-signing failures — a rotated APP_ENCRYPTION_KEY, an
// undecryptable signing key — must NOT be swallowed by it. Those are
// deployment-wide faults that have to abort the whole sync loudly, the same way
// manifest-verification failures already do.
async function upsertVersion(
  version: string,
  platform: string,
  arch: string,
  component: string,
  downloadUrl: string,
  signedMetadata: UpsertMetadata,
  releaseNotes?: string | null,
) {
  // Controlled fleet rollout (AGENT_AUTO_PROMOTE=false): register but do not
  // promote. Skip the demote UPDATE, insert isLatest:false, and OMIT isLatest
  // from the conflict `set` so an existing promoted row keeps its target.
  // When auto-promote is on (default) behavior is byte-for-byte unchanged.
  const autoPromote = getAgentAutoPromote();
  const edition = signedMetadata.edition;
  // #6098: own short system-scoped context around the write — the fetch that
  // produced signedMetadata already completed with no context held.
  await withSystemDbAccessContext(() => db.transaction(async (tx) => {
    if (autoPromote) {
      await tx
        .update(agentVersions)
        .set({ isLatest: false })
        .where(
          and(
            eq(agentVersions.platform, platform),
            eq(agentVersions.architecture, arch),
            eq(agentVersions.component, component),
            eq(agentVersions.edition, edition),
            eq(agentVersions.isLatest, true),
          ),
        );
    }

    await tx
      .insert(agentVersions)
      .values({
        version,
        platform,
        architecture: arch,
        downloadUrl,
        checksum: signedMetadata.checksum,
        releaseManifest: signedMetadata.releaseManifest,
        manifestSignature: signedMetadata.manifestSignature,
        signingKeyId: signedMetadata.signingKeyId,
        fileSize: BigInt(signedMetadata.size),
        releaseNotes: releaseNotes ?? null,
        isLatest: autoPromote,
        component,
        edition,
        minOsVersion: signedMetadata.minOs,
      })
      .onConflictDoUpdate({
        target: [
          agentVersions.version,
          agentVersions.platform,
          agentVersions.architecture,
          agentVersions.component,
          agentVersions.edition,
        ],
        set: {
          downloadUrl,
          checksum: signedMetadata.checksum,
          releaseManifest: signedMetadata.releaseManifest,
          manifestSignature: signedMetadata.manifestSignature,
          signingKeyId: signedMetadata.signingKeyId,
          fileSize: BigInt(signedMetadata.size),
          releaseNotes: releaseNotes ?? null,
          minOsVersion: keepKnownMinOs(),
          ...(autoPromote ? { isLatest: true } : {}),
        },
      });
  }));
}

// Narrow variant used only by backfillBackupRowsForVersion. upsertVersion's
// autoPromote branch is deliberately unsuitable here: it either demotes every
// other isLatest row for the tuple (autoPromote=true) or unconditionally
// registers isLatest=false (autoPromote=false) — neither expresses "set
// isLatest to whatever the sibling agent row already has, and touch nothing
// else." Never runs the demote UPDATE and only ever inserts/updates the
// single component=backup row for this (version, platform, architecture).
async function upsertBackupVersionExplicit(
  version: string,
  platform: string,
  arch: string,
  downloadUrl: string,
  metadata: {
    checksum: string;
    size: number;
    releaseManifest?: string;
    manifestSignature?: string;
    signingKeyId?: string;
    edition: string;
    minOs: string | null;
  },
  releaseNotes: string | null | undefined,
  isLatest: boolean,
) {
  // #6098: own short system-scoped context around the write.
  await withSystemDbAccessContext(() => db.transaction(async (tx) => {
    await tx
      .insert(agentVersions)
      .values({
        version,
        platform,
        architecture: arch,
        downloadUrl,
        checksum: metadata.checksum,
        releaseManifest: metadata.releaseManifest,
        manifestSignature: metadata.manifestSignature,
        signingKeyId: metadata.signingKeyId,
        fileSize: BigInt(metadata.size),
        releaseNotes: releaseNotes ?? null,
        isLatest,
        component: "backup",
        edition: metadata.edition,
        minOsVersion: metadata.minOs,
      })
      .onConflictDoUpdate({
        // Five columns, matching `agent_versions_version_platform_arch_component_edition_unique`.
        // A four-column target has no matching unique index, so Postgres would
        // reject the whole statement with 42P10 at runtime — invisible to the
        // mocked-DB unit tests around this function.
        target: [
          agentVersions.version,
          agentVersions.platform,
          agentVersions.architecture,
          agentVersions.component,
          agentVersions.edition,
        ],
        set: {
          downloadUrl,
          checksum: metadata.checksum,
          releaseManifest: metadata.releaseManifest,
          manifestSignature: metadata.manifestSignature,
          signingKeyId: metadata.signingKeyId,
          fileSize: BigInt(metadata.size),
          releaseNotes: releaseNotes ?? null,
          isLatest,
          minOsVersion: keepKnownMinOs(),
        },
      });
  }));
}
