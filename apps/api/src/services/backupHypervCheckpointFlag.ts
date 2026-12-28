/**
 * Rollout flag for the Hyper-V checkpoint backup method (#13125 W07a).
 *
 * `off` is the default: no backup is dispatched with `backupMethod:
 * "checkpoint"`, whatever a policy says, and the export method runs instead.
 * `canary` allows the method only for the organizations listed in
 * BACKUP_HYPERV_CHECKPOINT_ORG_IDS, and `on` allows it for every organization.
 * Restores of either kind never consult this flag.
 *
 * Whether the method is available is answered per organization by the
 * authenticated GET /backup/hyperv/checkpoint-availability route, never by the
 * public /config route (which cannot know who is asking).
 *
 * The environment is read on every call (nothing is cached).
 */

export type HypervCheckpointSetting = 'off' | 'canary' | 'on';

export const BACKUP_HYPERV_CHECKPOINT_ENV = 'BACKUP_HYPERV_CHECKPOINT';
export const BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV = 'BACKUP_HYPERV_CHECKPOINT_ORG_IDS';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOGGED_VALUE = 64;

const warnedSettingValues = new Set<string>();
const warnedOrgItems = new Set<string>();
let warnedEmptyCanary = false;

function describeValue(raw: string): string {
  return JSON.stringify(raw.slice(0, MAX_LOGGED_VALUE));
}

export function resolveHypervCheckpointSetting(env: NodeJS.ProcessEnv = process.env): HypervCheckpointSetting {
  const raw = env[BACKUP_HYPERV_CHECKPOINT_ENV];
  if (raw === undefined) return 'off';
  const value = raw.trim().toLowerCase();
  if (value === '') return 'off';
  if (value === 'off' || value === 'canary' || value === 'on') return value;

  if (!warnedSettingValues.has(raw)) {
    warnedSettingValues.add(raw);
    console.warn(
      `[backup-hyperv] ${BACKUP_HYPERV_CHECKPOINT_ENV}=${describeValue(raw)} is not one of off, canary, on; treating it as off`,
    );
  }
  return 'off';
}

function listedOrgIds(env: NodeJS.ProcessEnv): Set<string> {
  const ids = new Set<string>();
  const raw = env[BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV];
  if (!raw) return ids;
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (item === '') continue;
    if (!UUID_RE.test(item)) {
      if (!warnedOrgItems.has(item)) {
        warnedOrgItems.add(item);
        console.warn(
          `[backup-hyperv] ${BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV} entry ${describeValue(item)} is not a UUID; ignoring it`,
        );
      }
      continue;
    }
    ids.add(item.toLowerCase());
  }
  return ids;
}

/**
 * True when the checkpoint method may be dispatched for `orgId`: the flag is
 * `on`, or `canary` with the org listed. `null` (a partner-level policy with
 * no organization) is allowed only when the flag is `on`.
 */
export function hypervCheckpointEnabledForOrg(
  orgId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const setting = resolveHypervCheckpointSetting(env);
  if (setting === 'on') return true;
  if (setting !== 'canary' || orgId === null) return false;
  const listed = listedOrgIds(env);
  if (listed.size === 0 && !warnedEmptyCanary) {
    warnedEmptyCanary = true;
    console.warn(
      `[backup-hyperv] ${BACKUP_HYPERV_CHECKPOINT_ENV}=canary but ${BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV} lists no valid org; no org gets the checkpoint method`,
    );
  }
  return listed.has(orgId.toLowerCase());
}

/** Test-only: forget which values have already been warned about. */
export function resetHypervCheckpointFlagWarningsForTests(): void {
  warnedSettingValues.clear();
  warnedOrgItems.clear();
  warnedEmptyCanary = false;
}
