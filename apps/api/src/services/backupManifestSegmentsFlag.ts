/** Gates write offers only. Existing snapshots remain readable during rollback. */
export type ManifestSegmentsSetting = 'off' | 'canary' | 'on';

export const BACKUP_MANIFEST_SEGMENTS_ENV = 'BACKUP_MANIFEST_SEGMENTS';
export const BACKUP_MANIFEST_SEGMENTS_ORG_IDS_ENV = 'BACKUP_MANIFEST_SEGMENTS_ORG_IDS';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOGGED_VALUE = 64;

const warnedSettingValues = new Set<string>();
const warnedOrgItems = new Set<string>();
let warnedEmptyCanary = false;

function describeValue(raw: string): string {
  return JSON.stringify(raw.slice(0, MAX_LOGGED_VALUE));
}

export function resolveBackupManifestSegmentsSetting(env: NodeJS.ProcessEnv = process.env): ManifestSegmentsSetting {
  const raw = env[BACKUP_MANIFEST_SEGMENTS_ENV];
  if (raw === undefined) return 'off';
  const value = raw.trim().toLowerCase();
  if (value === '') return 'off';
  if (value === 'off' || value === 'canary' || value === 'on') return value;

  if (!warnedSettingValues.has(raw)) {
    warnedSettingValues.add(raw);
    console.warn(
      `[backup-manifest] ${BACKUP_MANIFEST_SEGMENTS_ENV}=${describeValue(raw)} is not one of off, canary, on; treating it as off`,
    );
  }
  return 'off';
}

function listedOrgIds(env: NodeJS.ProcessEnv): Set<string> {
  const ids = new Set<string>();
  const raw = env[BACKUP_MANIFEST_SEGMENTS_ORG_IDS_ENV];
  if (!raw) return ids;
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (item === '') continue;
    if (!UUID_RE.test(item)) {
      if (!warnedOrgItems.has(item)) {
        warnedOrgItems.add(item);
        console.warn(
          `[backup-manifest] ${BACKUP_MANIFEST_SEGMENTS_ORG_IDS_ENV} entry ${describeValue(item)} is not a UUID; ignoring it`,
        );
      }
      continue;
    }
    ids.add(item.toLowerCase());
  }
  return ids;
}

/**
 * True when segmented manifests may be offered for `orgId`: the flag is
 * `on`, or `canary` with the org listed. `null` (a partner-level policy with
 * no organization) is allowed only when the flag is `on`.
 */
export function manifestSegmentsEnabledForOrg(
  orgId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const setting = resolveBackupManifestSegmentsSetting(env);
  if (setting === 'on') return true;
  if (setting !== 'canary' || orgId === null) return false;
  const listed = listedOrgIds(env);
  if (listed.size === 0 && !warnedEmptyCanary) {
    warnedEmptyCanary = true;
    console.warn(
      `[backup-manifest] ${BACKUP_MANIFEST_SEGMENTS_ENV}=canary but ${BACKUP_MANIFEST_SEGMENTS_ORG_IDS_ENV} lists no valid org; no org gets segmented manifests`,
    );
  }
  return listed.has(orgId.toLowerCase());
}

/** Test-only: forget which values have already been warned about. */
export function resetManifestSegmentsFlagWarningsForTests(): void {
  warnedSettingValues.clear();
  warnedOrgItems.clear();
  warnedEmptyCanary = false;
}
