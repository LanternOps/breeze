import { hmacFingerprint } from '../../services/secretCrypto';
import { isDeniedRegistryTarget, isSecretBearingRegistryValue } from '../systemTools/sensitiveTargets';
import {
  POLICY_STATE_CONFIG_FILE_PATH_MAX_LENGTH,
  POLICY_STATE_CONFIG_KEY_MAX_LENGTH,
  POLICY_STATE_REGISTRY_PATH_MAX_LENGTH,
} from './policyStateLimits';

const REDACTED_POLICY_CONFIG_VALUE = '[redacted]';

const ALLOWED_CONFIG_KEYS_BY_PATH = new Map<string, Set<string>>([
  ['/etc/ssh/sshd_config', new Set([
    'allowtcpforwarding',
    'challengeresponseauthentication',
    'clientalivecountmax',
    'clientaliveinterval',
    'kbdinteractiveauthentication',
    'logingracetime',
    'maxauthtries',
    'passwordauthentication',
    'permitrootlogin',
    'protocol',
    'pubkeyauthentication',
    'usepam',
    'x11forwarding',
  ])],
  ['/etc/login.defs', new Set([
    'encrypt_method',
    'pass_max_days',
    'pass_min_days',
    'pass_warn_age',
    'uid_max',
    'uid_min',
    'umask',
  ])],
  ['/etc/audit/auditd.conf', new Set([
    'admin_space_left_action',
    'disk_error_action',
    'disk_full_action',
    'max_log_file',
    'max_log_file_action',
    'space_left_action',
  ])],
]);

const ALLOWED_SYSCTL_CONFIG_KEYS = new Set([
  'fs.protected_hardlinks',
  'fs.protected_symlinks',
  'kernel.dmesg_restrict',
  'kernel.kptr_restrict',
  'kernel.randomize_va_space',
  'net.ipv4.conf.all.accept_redirects',
  'net.ipv4.conf.all.log_martians',
  'net.ipv4.conf.all.rp_filter',
  'net.ipv4.conf.all.secure_redirects',
  'net.ipv4.conf.default.accept_redirects',
  'net.ipv4.conf.default.log_martians',
  'net.ipv4.conf.default.rp_filter',
  'net.ipv4.conf.default.secure_redirects',
  'net.ipv4.ip_forward',
  'net.ipv4.tcp_syncookies',
  'net.ipv6.conf.all.accept_redirects',
  'net.ipv6.conf.all.disable_ipv6',
  'net.ipv6.conf.default.accept_redirects',
  'net.ipv6.conf.default.disable_ipv6',
]);

function normalizePolicyConfigPath(value: string): string {
  const trimmed = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!trimmed.startsWith('/')) return '';
  const parts: string[] = [];
  for (const part of trimmed.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return '';
    parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function normalizePolicyConfigKey(value: string): string {
  return value.trim().toLowerCase();
}

export function isSensitivePolicyConfigKey(configKey: string): boolean {
  const normalized = normalizePolicyConfigKey(configKey).replace(/[\s.-]+/g, '_');
  if (['password', 'passwd', 'pwd', 'secret', 'token', 'bearer', 'credential'].includes(normalized)) {
    return true;
  }
  return normalized.includes('api_key')
    || normalized.includes('apikey')
    || normalized.includes('access_key')
    || normalized.includes('private_key')
    || normalized.includes('client_secret')
    || normalized.includes('auth_token')
    || normalized.endsWith('token')
    || normalized.endsWith('secret');
}

export function isAllowedPolicyConfigProbe(filePath: string, configKey: string): boolean {
  if (filePath.length > POLICY_STATE_CONFIG_FILE_PATH_MAX_LENGTH
    || configKey.length > POLICY_STATE_CONFIG_KEY_MAX_LENGTH) {
    return false;
  }
  const normalizedPath = normalizePolicyConfigPath(filePath);
  const normalizedKey = normalizePolicyConfigKey(configKey);
  if (!normalizedPath || !normalizedKey || isSensitivePolicyConfigKey(normalizedKey)) {
    return false;
  }

  const exactKeys = ALLOWED_CONFIG_KEYS_BY_PATH.get(normalizedPath);
  if (exactKeys?.has(normalizedKey)) {
    return true;
  }

  const sysctlPathAllowed = normalizedPath === '/etc/sysctl.conf'
    || (normalizedPath.startsWith('/etc/sysctl.d/') && normalizedPath.endsWith('.conf'));
  return sysctlPathAllowed && ALLOWED_SYSCTL_CONFIG_KEYS.has(normalizedKey);
}

export function redactSensitivePolicyConfigValue(
  configKey: string,
  value: IncomingPolicyConfigStateEntry['configValue']
): IncomingPolicyConfigStateEntry['configValue'] {
  return isSensitivePolicyConfigKey(configKey) ? REDACTED_POLICY_CONFIG_VALUE : value;
}

export type IncomingPolicyConfigStateEntry = {
  filePath: string;
  configKey: string;
  configValue?: string | number | boolean | null;
  collectedAt?: string;
};

export function sanitizePolicyConfigStateEntries<T extends IncomingPolicyConfigStateEntry>(entries: T[]): T[] {
  return entries.flatMap((entry) => {
    const filePath = normalizePolicyConfigPath(entry.filePath);
    const configKey = entry.configKey.trim();
    if (!isAllowedPolicyConfigProbe(filePath, configKey)) {
      return [];
    }

    return [{
      ...entry,
      filePath,
      configKey,
      configValue: redactSensitivePolicyConfigValue(configKey, entry.configValue),
    } as T];
  });
}

/**
 * #11976: a compliance registry_check now reaches the agent's probe list, and
 * the agent reads it as LocalSystem and uploads the value. Refuse the same
 * credential stores (HKLM\\SAM, HKLM\\SECURITY incl. LSA secrets) that the
 * registry browser tools refuse, whatever the hive spelling or separator.
 * The hive is the first path segment, as the agent's probe resolver splits it.
 */
export function isAllowedPolicyRegistryProbe(registryPath: string): boolean {
  if (registryPath.length > POLICY_STATE_REGISTRY_PATH_MAX_LENGTH) return false;
  const { hive, subPath } = splitPolicyRegistryPath(registryPath);
  return !isDeniedRegistryTarget(hive, subPath);
}

/** The hive and sub-path the agent's probe resolver opens for `registryPath`. */
function splitPolicyRegistryPath(registryPath: string): { hive: string; subPath: string } {
  const normalized = registryPath.trim().replace(/\//g, '\\');
  const separator = normalized.indexOf('\\');
  const hive = separator === -1 ? normalized : normalized.slice(0, separator);
  // The agent TrimSpaces the sub-path too, so `HKLM\ SAM` opens SAM.
  const subPath = separator === -1 ? '' : normalized.slice(separator + 1).trim();
  return { hive, subPath };
}

/**
 * A compliance rule may check a value that holds a secret (the autologon
 * password). The agent still reads it, but the server stores only its match
 * key, never the value, and compares a rule's expected value by its key.
 */
export function isSecretPolicyRegistryValue(registryPath: string, valueName: string): boolean {
  const { hive, subPath } = splitPolicyRegistryPath(registryPath);
  return isSecretBearingRegistryValue(hive, subPath, valueName);
}

const POLICY_REGISTRY_VALUE_KEY_DOMAIN = 'policy-registry-value\0';
const POLICY_REGISTRY_VALUE_KEY_LABEL = 'po1';

/**
 * A keyed fingerprint of a value as a compliance rule compares it (trimmed,
 * case-insensitive), for one organization: the same value in two
 * organizations gives two unrelated keys. Equal for values a rule treats as
 * equal; it does not reveal the value. The key names its organization, so a
 * key kept for another organization is never compared. Comparable only within
 * one encryption-key generation. Null when the organization is not known.
 */
export function policyRegistryValueMatchKey(orgId: string, value: string | null): string | null {
  if (value === null || !orgId) return null;
  const keyed = hmacFingerprint(`${POLICY_REGISTRY_VALUE_KEY_DOMAIN}${orgId}\0${value.trim().toLowerCase()}`);
  return `${POLICY_REGISTRY_VALUE_KEY_LABEL}:${orgId}:${keyed}`;
}

/**
 * The value to store for a reported registry value of a device in `orgId`:
 * its match key when it holds a secret. Fails closed to null.
 */
export function storablePolicyRegistryValue(orgId: string, registryPath: string, valueName: string, value: string | null): string | null {
  if (!isSecretPolicyRegistryValue(registryPath, valueName)) return value;
  try {
    return policyRegistryValueMatchKey(orgId, value);
  } catch {
    return null;
  }
}

/**
 * Compare a rule's expected value with a match key stored for a device in
 * `orgId`. `withheld` when the organization is not known, or the stored value
 * is not a key of this organization and the current key generation (a value
 * stored as reported before keys were kept, a key kept for another
 * organization, or a key from before a key rotation): the rule cannot be
 * decided until the device reports again.
 */
export function comparePolicyRegistryValueMatchKey(
  orgId: string,
  stored: string | null,
  expectedValue: string,
): 'matched' | 'mismatched' | 'withheld' {
  let expectedKey: string | null;
  try {
    expectedKey = policyRegistryValueMatchKey(orgId, expectedValue);
  } catch {
    return 'withheld';
  }
  if (stored === null || expectedKey === null) return 'withheld';
  // Everything before the keyed part: label, organization and key generation.
  const binding = (key: string) => key.slice(0, key.lastIndexOf(':') + 1);
  if (!stored.startsWith(`${POLICY_REGISTRY_VALUE_KEY_LABEL}:`) || binding(stored) !== binding(expectedKey)) return 'withheld';
  return stored === expectedKey ? 'matched' : 'mismatched';
}

export type IncomingPolicyRegistryStateEntry = {
  registryPath: string;
  valueName: string;
};

/** Ingest-side twin of the probe filter: drop credential-store values an agent reports anyway. */
export function sanitizePolicyRegistryStateEntries<T extends IncomingPolicyRegistryStateEntry>(entries: T[]): T[] {
  return entries.filter((entry) => isAllowedPolicyRegistryProbe(entry.registryPath));
}

/**
 * #11976: registry paths in compliance inline settings that the probe builder
 * (derivePolicyStateProbesFromRules) drops, so the agent never collects them
 * and the rule would report "Registry value not found" on every evaluation.
 * The write paths refuse these up front instead: the feature-link routes with
 * a 400, the AI tool with a readable error, and the service as the backstop.
 * Reads each rule the way the probe builder does (type, then the camelCase or
 * snake_case path, trimmed). Returns distinct paths in first-seen order.
 */
export function uncollectableComplianceRegistryPaths(settings: unknown): string[] {
  if (!settings || typeof settings !== 'object') return [];
  const items = (settings as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const refused = new Set<string>();
  for (const item of items) {
    const rules = item && typeof item === 'object' ? (item as { rules?: unknown }).rules : undefined;
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      const raw = rule as Record<string, unknown>;
      const type = raw.type ?? raw.name;
      if (typeof type !== 'string' || type.trim().toLowerCase() !== 'registry_check') continue;
      const path = raw.registryPath ?? raw.registry_path;
      if (typeof path !== 'string' || path.trim() === '') continue;
      if (!isAllowedPolicyRegistryProbe(path.trim())) refused.add(path.trim());
    }
  }
  return [...refused];
}

export function uncollectableComplianceRegistryPathMessage(path: string): string {
  return `The registry path "${path}" cannot be used in a compliance rule: values under it are never collected from devices, so the rule would always report "Registry value not found". Choose a different key.`;
}
