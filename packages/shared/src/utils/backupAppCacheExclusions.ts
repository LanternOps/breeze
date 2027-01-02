import { normalizeExclusionPatternAnchored } from './backupExclusionGlob';

/**
 * Built-in application-cache exclusions for file backups (#14580).
 *
 * When a configuration policy's Backup tab has "Skip application caches" on
 * (the default; an absent setting counts as on), the server appends these
 * patterns to the exclusions it sends with every file backup
 * (apps/api/src/jobs/backupWorker.ts, resolveBackupTargets). The web Backup
 * tab lists them from this same constant, so what the user is shown is what
 * the agent receives.
 *
 * Rules for this list:
 *  - Only data the application rebuilds or downloads again by itself.
 *  - Never documents, .pst files, cloud-synced folders, browser profile data
 *    other than caches (bookmarks, saved passwords, history, preferences), or
 *    AppData/Roaming as a whole.
 *  - Prefer a named cache folder over a broad pattern.
 *
 * Patterns use the agent's dialect (agent/internal/backup/exclude.go): a
 * pattern with a slash matches at any depth, `*` is one path segment, `**`
 * any number, and matching is case-insensitive on Windows only. The whole list
 * is sent to every device whatever its OS; a pattern for another OS simply
 * matches nothing there.
 *
 * Pinned by packages/shared/src/fixtures/backup-app-cache-exclusions.json,
 * which the Go agent's contract test replays against the real matcher. After
 * changing this list, update that fixture's `groups` (the TS test prints it).
 */
export type BackupAppCacheExclusionGroup = {
  /** Stable id; the web app derives its i18n key from it. */
  readonly id: string;
  readonly os: 'windows' | 'macos' | 'linux' | 'any';
  /** English label, for docs and logs. The web app shows a translated one. */
  readonly label: string;
  readonly patterns: readonly string[];
};

const chromiumProfileCaches = (userData: string): string[] => [
  `**/${userData}/*/Cache/**`,
  `**/${userData}/*/Code Cache/**`,
  `**/${userData}/*/GPUCache/**`,
  `**/${userData}/*/Service Worker/CacheStorage/**`,
  `**/${userData}/*/Service Worker/ScriptCache/**`,
];

export const BACKUP_APP_CACHE_EXCLUSION_GROUPS: readonly BackupAppCacheExclusionGroup[] = [
  {
    id: 'windowsTemp',
    os: 'windows',
    label: 'Windows temporary files and web cache',
    patterns: [
      '**/AppData/Local/Temp/**',
      '**/AppData/Local/Microsoft/Windows/INetCache/**',
    ],
  },
  {
    id: 'chrome',
    os: 'windows',
    label: 'Google Chrome caches',
    patterns: chromiumProfileCaches('AppData/Local/Google/Chrome/User Data'),
  },
  {
    id: 'edge',
    os: 'windows',
    label: 'Microsoft Edge caches',
    patterns: chromiumProfileCaches('AppData/Local/Microsoft/Edge/User Data'),
  },
  {
    id: 'firefox',
    os: 'windows',
    label: 'Firefox caches',
    patterns: [
      '**/AppData/Local/Mozilla/Firefox/Profiles/*/cache2/**',
      '**/AppData/Local/Mozilla/Firefox/Profiles/*/startupCache/**',
    ],
  },
  {
    id: 'newOutlook',
    os: 'windows',
    label: 'New Outlook local store (synced again from the mail server)',
    patterns: ['**/AppData/Local/Microsoft/Olk/EBWebView/**'],
  },
  {
    id: 'teams',
    os: 'windows',
    label: 'Microsoft Teams cache',
    patterns: ['**/AppData/Local/Packages/MSTeams_8wekyb3d8bbwe/LocalCache/**'],
  },
  {
    id: 'spotify',
    os: 'windows',
    label: 'Spotify cache',
    patterns: [
      '**/AppData/Local/Spotify/Storage/**',
      '**/AppData/Local/Packages/SpotifyAB.SpotifyMusic_zpdnekdrzrea0/LocalCache/**',
    ],
  },
  {
    id: 'desktopApps',
    os: 'windows',
    label: 'Desktop app caches (Cache, Code Cache and GPUCache folders directly under an app folder in AppData)',
    patterns: [
      '**/AppData/*/*/Cache/**',
      '**/AppData/*/*/Code Cache/**',
      '**/AppData/*/*/GPUCache/**',
    ],
  },
  {
    id: 'editorExtensions',
    os: 'any',
    label: 'VS Code extensions (installed again from the marketplace)',
    patterns: ['**/.vscode/extensions/**'],
  },
  {
    id: 'macosCaches',
    os: 'macos',
    label: 'macOS caches (Library/Caches)',
    patterns: ['**/Library/Caches/**'],
  },
  {
    id: 'linuxCaches',
    os: 'linux',
    label: 'Linux caches (.cache)',
    patterns: ['**/.cache/**'],
  },
];

/** Every built-in pattern, in group order. */
export const BACKUP_APP_CACHE_EXCLUSIONS: readonly string[] =
  BACKUP_APP_CACHE_EXCLUSION_GROUPS.flatMap((g) => g.patterns);

/**
 * Whether a file backup's targets skip application caches. Absent, or any
 * value other than `false`, is on: a policy saved before #14580 has no key.
 */
export function skipsAppCaches(targets: unknown): boolean {
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) return true;
  return (targets as Record<string, unknown>).skipAppCaches !== false;
}

/**
 * Key for spotting two spellings the agent treats identically: after the
 * agent's own normalization (trim, `\` → `/`, outer slashes), an unanchored
 * slash pattern already has an implicit leading `**`, so `**\/a/**` and `a/**`
 * are the same rule. Case is NOT folded: macOS and Linux agents match
 * case-sensitively.
 */
function equivalenceKey(pattern: string): string {
  const { normalized, anchored } = normalizeExclusionPatternAnchored(pattern);
  if (anchored) return `/${normalized}`;
  if (!normalized.includes('/')) return normalized;
  return normalized.replace(/^(\*\*\/)+/, '');
}

/**
 * The exclusions a file backup sends when application caches are skipped:
 * the policy's own patterns unchanged and in order, then every built-in
 * pattern the policy does not already have.
 */
export function mergeAppCacheExclusions(policyExcludes: readonly string[] | undefined): string[] {
  const own = policyExcludes ? [...policyExcludes] : [];
  const seen = new Set(own.map(equivalenceKey));
  const merged = own;
  for (const pattern of BACKUP_APP_CACHE_EXCLUSIONS) {
    const key = equivalenceKey(pattern);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(pattern);
  }
  return merged;
}
