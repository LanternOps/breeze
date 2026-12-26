import { getGithubAgentUrl, getGithubQuickSupportUrl } from './binarySource';

/**
 * The binaries Quick Support can hand an end user, in the order they are tried
 * (#14466). Shared by the download route (routes/supportPublic.ts) and the
 * `signed` answer on /check (services/windowsAgentSigning.ts), so the page
 * describes the same binary the download serves.
 *
 * 1. The Quick Support build: cmd/breeze-agent built with the `quicksupport`
 *    tag. It runs only `support` and leaves out network isolation and
 *    management posture detection. Releases from before #14466 do not carry
 *    it.
 * 2. The full Windows agent, which Quick Support served on its own before.
 *
 * The next binary is tried only when the previous one is absent:
 * - GitHub release (BINARY_SOURCE=github): a 404 for the asset. Any other
 *   failure ends the attempt, and the caller reports the client unavailable
 *   rather than serving a different binary than the one it looked for.
 * - Local mode: the asset is in neither the object store nor AGENT_BINARY_DIR.
 *   An object-store miss or failure falls back to the disk copy of the SAME
 *   asset, as the full agent always has, so an object-store error on the
 *   optional Quick Support build followed by no disk copy also counts as
 *   absent. That keeps a store that answers a missing object with 403 (no
 *   list permission) serving the full agent, exactly as before #14466.
 *
 * The download route and the `signed` check apply the same rule, so both
 * describe the same binary.
 */

const SUPPORT_CLIENT_OS = 'windows';
const SUPPORT_CLIENT_ARCH = 'amd64';

export const QUICK_SUPPORT_CLIENT_FILENAME = `breeze-quick-support-${SUPPORT_CLIENT_OS}-${SUPPORT_CLIENT_ARCH}.exe`;
export const FULL_AGENT_CLIENT_FILENAME = `breeze-agent-${SUPPORT_CLIENT_OS}-${SUPPORT_CLIENT_ARCH}.exe`;

export type SupportClientAsset = {
  /** Release asset name; also the object-store key suffix and on-disk name. */
  readonly filename: string;
  /** The pinned release's download URL for this asset (may throw on a malformed tag). */
  readonly githubUrl: () => string;
  /**
   * True when absence is the expected state on older releases, so it is not
   * worth a log line on every download.
   */
  readonly optional: boolean;
};

export const SUPPORT_CLIENT_ASSETS: readonly SupportClientAsset[] = [
  {
    filename: QUICK_SUPPORT_CLIENT_FILENAME,
    githubUrl: () => getGithubQuickSupportUrl(SUPPORT_CLIENT_OS, SUPPORT_CLIENT_ARCH),
    optional: true,
  },
  {
    filename: FULL_AGENT_CLIENT_FILENAME,
    githubUrl: () => getGithubAgentUrl(SUPPORT_CLIENT_OS, SUPPORT_CLIENT_ARCH),
    optional: false,
  },
];
