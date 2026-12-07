/**
 * Rollout stages for Breeze Assist per-person credentials and Assist requests
 * (#13240 W04, spec §4). A rollout tool, not a setting: operators move a
 * partner from `off` to `canary` (listed partners only) to `on`.
 *
 *   ASSIST_IDENTITY_ROLLOUT      off | canary | on   (default off)
 *   ASSIST_IDENTITY_PARTNER_IDS  CSV of partner UUIDs for `canary`
 *   ASSIST_REQUESTS_ROLLOUT      off | canary | on   (default off)
 *   ASSIST_REQUESTS_PARTNER_IDS  CSV of partner UUIDs for `canary`
 *
 * Requests are never on where identity is off: a request belongs to a person,
 * so it needs the per-person credential.
 *
 * Once a device is enforced (`devices.assist_identity_enforced_at`), it stays
 * enforced: rolling a partner back stops NEW devices from being enforced but
 * never clears a stamp. An enforced device keeps minting even with the
 * rollout off, so its people never fall back to the per-device credential.
 *
 * The environment is read on every call (nothing is cached). Invalid values
 * refuse the boot in config/validate.ts; here they read as `off`.
 */

export type AssistRolloutStage = 'off' | 'canary' | 'on';

export const ASSIST_IDENTITY_ROLLOUT_ENV = 'ASSIST_IDENTITY_ROLLOUT';
export const ASSIST_IDENTITY_PARTNER_IDS_ENV = 'ASSIST_IDENTITY_PARTNER_IDS';
export const ASSIST_REQUESTS_ROLLOUT_ENV = 'ASSIST_REQUESTS_ROLLOUT';
export const ASSIST_REQUESTS_PARTNER_IDS_ENV = 'ASSIST_REQUESTS_PARTNER_IDS';

export const ASSIST_ROLLOUT_STAGES: readonly AssistRolloutStage[] = ['off', 'canary', 'on'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOGGED_VALUE = 64;
const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

export function resolveAssistRolloutStage(name: string, env: NodeJS.ProcessEnv = process.env): AssistRolloutStage {
  const raw = env[name];
  if (raw === undefined) return 'off';
  const value = raw.trim().toLowerCase();
  if (value === '') return 'off';
  if ((ASSIST_ROLLOUT_STAGES as readonly string[]).includes(value)) return value as AssistRolloutStage;
  warnOnce(`${name}=${raw}`, `[assist-rollout] ${name}=${JSON.stringify(raw.slice(0, MAX_LOGGED_VALUE))} is not one of off, canary, on; treating it as off`);
  return 'off';
}

function partnerListed(name: string, partnerId: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env[name];
  if (!raw) return false;
  const wanted = partnerId.toLowerCase();
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (item === '') continue;
    if (!UUID_RE.test(item)) {
      warnOnce(`${name}:${item}`, `[assist-rollout] ${name} entry ${JSON.stringify(item.slice(0, MAX_LOGGED_VALUE))} is not a UUID; ignoring it`);
      continue;
    }
    if (item.toLowerCase() === wanted) return true;
  }
  return false;
}

function stageOn(stageEnv: string, listEnv: string, partnerId: string | null, env: NodeJS.ProcessEnv): boolean {
  const stage = resolveAssistRolloutStage(stageEnv, env);
  if (stage === 'on') return true;
  if (stage !== 'canary' || !partnerId) return false;
  return partnerListed(listEnv, partnerId, env);
}

/** True when per-person Assist credentials are rolled out to this partner. */
export function assistIdentityStage(partnerId: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  return stageOn(ASSIST_IDENTITY_ROLLOUT_ENV, ASSIST_IDENTITY_PARTNER_IDS_ENV, partnerId, env);
}

/** True when Assist requests are rolled out to this partner. Never true where identity is off. */
export function assistRequestsStage(partnerId: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  return assistIdentityStage(partnerId, env)
    && stageOn(ASSIST_REQUESTS_ROLLOUT_ENV, ASSIST_REQUESTS_PARTNER_IDS_ENV, partnerId, env);
}

export interface AssistIdentityDeviceState {
  assistPrincipalProtocolVersion: number;
  assistIdentityEnforcedAt: Date | null;
}

/** The agent may ask for per-person credentials for this device. */
export function deviceMayMint(
  device: AssistIdentityDeviceState,
  partnerId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (device.assistPrincipalProtocolVersion < 1) return false;
  return device.assistIdentityEnforcedAt !== null || assistIdentityStage(partnerId, env);
}

/**
 * The heartbeat stamps `assist_identity_enforced_at` when this is true. Only a
 * device that reports protocol 1 inside an enabled rollout, and only once.
 */
export function shouldEnforceAssistIdentity(
  device: AssistIdentityDeviceState,
  partnerId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return device.assistIdentityEnforcedAt === null
    && device.assistPrincipalProtocolVersion >= 1
    && assistIdentityStage(partnerId, env);
}

/** Test-only: forget which values have been warned about. */
export function resetAssistRolloutWarningsForTests(): void {
  warned.clear();
}
