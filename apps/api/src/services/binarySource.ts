import { getReleaseSourceReleaseBase, getReleaseSourceRepository } from './releaseSource';
import { isSigningInputAssetName } from './releaseAssetTrust';

export type BinarySource = 'local' | 'github';

let binarySourceWarned = false;

export function getBinarySource(): BinarySource {
  const raw = (process.env.BINARY_SOURCE || 'github').trim().toLowerCase();
  if (raw === 'local') return 'local';
  if (raw !== 'github' && !binarySourceWarned) {
    console.warn(`[binarySource] Unrecognized BINARY_SOURCE="${raw}", defaulting to "github"`);
    binarySourceWarned = true;
  }
  return 'github';
}

/**
 * Controls whether binarySync auto-promotes a newly-registered binary to the
 * fleet upgrade target (agent_versions.isLatest=true). Defaults TRUE so existing
 * self-host behavior is unchanged: publishing/syncing a release immediately
 * becomes the upgrade target. Set AGENT_AUTO_PROMOTE=false to decouple
 * registration from promotion — new binaries become downloadable but the fleet
 * upgrade target only changes via the explicit POST /agent-versions/promote
 * endpoint. See docs/superpowers/specs/agent/2026-06-23-controlled-agent-fleet-rollout.md.
 */
export function getAgentAutoPromote(): boolean {
  const raw = process.env.AGENT_AUTO_PROMOTE?.trim().toLowerCase();
  if (raw === undefined || raw === '') return true; // default: preserve current behavior
  return !['false', '0', 'no', 'off'].includes(raw);
}

function envTrim(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * The binaries release this server image is paired with.
 *
 * Baked into the image as BREEZE_BINARIES_VERSION by the release pipeline, and
 * set ONLY on server-only releases (a release that rebuilds the API/web/portal
 * images but carries the previous full release's agent binaries forward). Full
 * release images bake an empty value, so this returns undefined and every
 * caller falls back to its pre-pairing expression unchanged.
 *
 * Never set this from compose: `${VAR:-}` in an `environment:` block would
 * override the baked value with an empty string. Enforced by
 * config/binariesVersionEnvContract.test.ts.
 */
export function getPairedBinariesVersion(): string | undefined {
  return envTrim('BREEZE_BINARIES_VERSION');
}

/**
 * The release whose agent binaries this server registers, redirects to and
 * verifies against: an explicit BINARY_VERSION override (bring-your-own
 * signing), else the image's paired binaries release, else the server's own
 * BREEZE_VERSION, else "latest". Whitespace-only values count as unset.
 */
export function getBinariesVersion(): string {
  return (
    envTrim('BINARY_VERSION') ??
    getPairedBinariesVersion() ??
    envTrim('BREEZE_VERSION') ??
    'latest'
  );
}

/** @deprecated Alias kept for existing callers; identical to getBinariesVersion(). */
export const getGithubReleaseVersion = getBinariesVersion;

export function getGithubReleasePageUrl(): string {
  const version = getGithubReleaseVersion();
  if (version === 'latest') {
    return `${getReleaseSourceReleaseBase()}/latest`;
  }
  return `${getReleaseSourceReleaseBase()}/tag/v${version}`;
}

// agent_versions rows store a bare semver ("0.105.1"); the env var is also
// bare by convention. Normalize either form to the "v"-prefixed release tag.
function toReleaseTag(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

const RELEASE_TAG_RE = /^v[0-9A-Za-z._-]+$/;

/**
 * Whether `version` could ever become a release-download URL. The public
 * download routes check a caller's `?version=` with this BEFORE looking it up
 * in agent_versions: a value that fails here can never be redirected to, and a
 * control character (a NUL byte in particular, which Postgres rejects) must
 * not turn a refusal into a database fault.
 */
export function isServableGithubReleaseVersion(version: string): boolean {
  return RELEASE_TAG_RE.test(toReleaseTag(version));
}

// `version` overrides the per-process env resolution (BINARY_VERSION /
// BREEZE_VERSION). Callers that must agree with a checksum served from the
// agent_versions row — the public component-download routes, see
// services/promotedAgentVersion.ts and issue #3499 — pass the promoted row's
// version explicitly so the bytes and the checksum come from one source.
// Omitting it preserves the historical env-resolved behavior.
function githubDownloadBase(version?: string): string {
  const resolved = version ?? getGithubReleaseVersion();
  if (resolved === 'latest') {
    return `${getReleaseSourceReleaseBase()}/latest/download`;
  }
  const tag = toReleaseTag(resolved);
  // The tag is now interpolated into a URL path from a DB row (creatable via
  // POST /agent-versions) rather than only from env, and agent_versions.version
  // has no format constraint. Refuse anything that could escape the release
  // path instead of 404ing mysteriously — the same standard releaseSource.ts
  // applies to the repository segment.
  if (!RELEASE_TAG_RE.test(tag)) {
    throw new Error(`Refusing to build a download URL for malformed release tag "${tag}"`);
  }
  return `${getReleaseSourceReleaseBase()}/download/${tag}`;
}

// Spec 3c serving-surface guard: routes/agents/download.ts redirects and
// routes/supportPublic.ts proxies whatever URL these builders produce, without
// ever seeing a manifest. All canonical asset filenames are static strings
// today, so this is a tripwire against a future builder (or refactor) leaking
// a signing-input asset onto a public surface.
function githubAssetDownloadUrl(filename: string, version?: string): string {
  if (isSigningInputAssetName(filename)) {
    throw new Error(
      `Refusing to build a download URL for signing-input asset "${filename}"`,
    );
  }
  return `${githubDownloadBase(version)}/${filename}`;
}

export function getGithubReleaseRepository(): string {
  return getReleaseSourceRepository();
}

export function getGithubExpectedReleaseTag(version?: string): string | null {
  const resolvedVersion = version ?? getGithubReleaseVersion();
  if (resolvedVersion === 'latest') return null;
  return resolvedVersion.startsWith('v') ? resolvedVersion : `v${resolvedVersion}`;
}

export function getGithubReleaseArtifactManifestUrl(version?: string): string {
  return `${githubDownloadBase(version)}/release-artifact-manifest.json`;
}

export function getGithubReleaseArtifactManifestSignatureUrl(version?: string): string {
  return `${githubDownloadBase(version)}/release-artifact-manifest.json.ed25519`;
}

export function getGithubAgentUrl(os: string, arch: string, version?: string): string {
  const extension = os === 'windows' ? '.exe' : '';
  const filename = `breeze-agent-${os}-${arch}${extension}`;
  return githubAssetDownloadUrl(filename, version);
}

// breeze-quick-support-windows-amd64.exe — the Windows Quick Support client
// (#14466): cmd/breeze-agent built with the `quicksupport` tag, which runs only
// `support` and leaves out network isolation and management posture detection.
// Served by routes/supportPublic.ts in place of the full agent when the pinned
// release carries it. Never an agent upgrade target: binarySync only registers
// breeze-agent-* names.
export function getGithubQuickSupportUrl(os: string, arch: string, version?: string): string {
  const extension = os === 'windows' ? '.exe' : '';
  const filename = `breeze-quick-support-${os}-${arch}${extension}`;
  return githubAssetDownloadUrl(filename, version);
}

export function getGithubBackupUrl(os: string, arch: string, version?: string): string {
  const extension = os === 'windows' ? '.exe' : '';
  const filename = `breeze-backup-${os}-${arch}${extension}`;
  return githubAssetDownloadUrl(filename, version);
}

// breeze-recovery-linux-<arch>.iso — the bare-metal recovery media (W04b),
// built by the build-recovery-media release job alongside breeze-backup and
// listed in the release manifest like any other asset. Linux only in this
// release (Windows media is W07); the recovery-iso component and
// /download/recovery-iso/:os/:arch route reject any other os value.
export function getGithubRecoveryIsoUrl(arch: string, version?: string): string {
  const filename = `breeze-recovery-linux-${arch}.iso`;
  return githubAssetDownloadUrl(filename, version);
}

export function getGithubAgentPkgUrl(os: string, arch: string, version?: string): string {
  const filename = `breeze-agent-${os}-${arch}.pkg`;
  return githubAssetDownloadUrl(filename, version);
}

export function getGithubWatchdogUrl(os: string, arch: string, version?: string): string {
  const extension = os === 'windows' ? '.exe' : '';
  const filename = `breeze-watchdog-${os}-${arch}${extension}`;
  return githubAssetDownloadUrl(filename, version);
}

// breeze-user-helper is the GUI-subsystem sibling of breeze-agent. The agent
// only prefetches it on Windows today, but this mirrors the other per-(os,arch)
// asset URL helpers and stays OS-general. It is a distinct release asset from
// the Tauri "helper" app served by HELPER_FILENAMES — don't conflate the two
// (#1878).
export function getGithubUserHelperUrl(os: string, arch: string, version?: string): string {
  const extension = os === 'windows' ? '.exe' : '';
  const filename = `breeze-user-helper-${os}-${arch}${extension}`;
  return githubAssetDownloadUrl(filename, version);
}

/**
 * The built-in YARA pack release asset (#6263 W03b) — server content built by
 * release.yml for every release kind and covered by its signed manifest.
 */
export const YARA_BUILTIN_PACK_ASSET_NAME = 'breeze-yara-builtin.json';

export function getGithubYaraBuiltinPackUrl(version?: string): string {
  return githubAssetDownloadUrl(YARA_BUILTIN_PACK_ASSET_NAME, version);
}

export function getGithubRegularMsiUrl(): string {
  return githubAssetDownloadUrl('breeze-agent.msi');
}

export const VIEWER_FILENAMES: Record<string, string> = {
  macos: 'breeze-viewer-macos.dmg',
  windows: 'breeze-viewer-windows.msi',
  linux: 'breeze-viewer-linux.AppImage',
};

export function getGithubViewerUrl(platform: string): string {
  const filename = VIEWER_FILENAMES[platform];
  if (!filename) throw new Error(`Unknown viewer platform: ${platform}`);
  return githubAssetDownloadUrl(filename);
}

export const HELPER_FILENAMES: Record<string, string> = {
  darwin: 'breeze-helper-macos.dmg',
  windows: 'breeze-helper-windows.msi',
  linux: 'breeze-helper-linux.AppImage',
};

export function getGithubHelperUrl(os: string, version?: string): string {
  const filename = HELPER_FILENAMES[os];
  if (!filename) throw new Error(`Unknown helper OS: ${os}`);
  return githubAssetDownloadUrl(filename, version);
}

/**
 * URL of the notarized Breeze Installer.app.zip for the current release.
 * Asset is uploaded by the build-macos-installer-app job in release.yml.
 */
export function getGithubInstallerAppUrl(): string {
  // GitHub Releases auto-rewrites spaces in attached asset filenames to dots,
  // so the on-disk artifact "Breeze Installer.app.zip" is served at this URL.
  return githubAssetDownloadUrl('Breeze.Installer.app.zip');
}
