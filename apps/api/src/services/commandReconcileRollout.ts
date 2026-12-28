/**
 * Operator rollout switch for command reconcile (#14621).
 *
 *   COMMAND_RECONCILE          off | canary | on   (default off)
 *   COMMAND_RECONCILE_ORG_IDS  CSV of organization UUIDs for `canary`
 *
 * The environment is read on every call. A typo refuses the boot in
 * config/validate.ts; here it reads as `off`.
 */

export type CommandReconcileStage = 'off' | 'canary' | 'on';

export const COMMAND_RECONCILE_ENV = 'COMMAND_RECONCILE';
export const COMMAND_RECONCILE_ORG_IDS_ENV = 'COMMAND_RECONCILE_ORG_IDS';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOGGED_VALUE = 64;
const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

export function commandReconcileStage(env: NodeJS.ProcessEnv = process.env): CommandReconcileStage {
  const raw = env[COMMAND_RECONCILE_ENV];
  if (!raw) return 'off';
  const value = raw.trim().toLowerCase();
  if (value === 'off' || value === 'canary' || value === 'on') return value;
  if (value !== '') {
    warnOnce(
      `${COMMAND_RECONCILE_ENV}=${raw}`,
      `[command-reconcile] ${COMMAND_RECONCILE_ENV}=${JSON.stringify(raw.slice(0, MAX_LOGGED_VALUE))} is not one of off, canary, on; treating it as off`,
    );
  }
  return 'off';
}

function orgListed(orgId: string, env: NodeJS.ProcessEnv): boolean {
  const wanted = orgId.toLowerCase();
  let listed = false;
  for (const part of (env[COMMAND_RECONCILE_ORG_IDS_ENV] ?? '').split(',')) {
    const item = part.trim();
    if (item === '') continue;
    if (!UUID_RE.test(item)) {
      warnOnce(
        `${COMMAND_RECONCILE_ORG_IDS_ENV}:${item}`,
        `[command-reconcile] ${COMMAND_RECONCILE_ORG_IDS_ENV} entry ${JSON.stringify(item.slice(0, MAX_LOGGED_VALUE))} is not a UUID; ignoring it`,
      );
    } else if (item.toLowerCase() === wanted) {
      listed = true;
    }
  }
  return listed;
}

/** With no organization, only `on` is enabled. */
export function commandReconcileEnabledForOrg(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const stage = commandReconcileStage(env);
  if (stage === 'off') return false;
  if (stage === 'on') return true;
  return Boolean(orgId) && orgListed(orgId as string, env);
}

/** Test-only: forget which values have been warned about. */
export function resetCommandReconcileWarningsForTests(): void {
  warned.clear();
}
