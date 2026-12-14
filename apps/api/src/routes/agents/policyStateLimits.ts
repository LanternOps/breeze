/**
 * Length limits for the policy state an agent reports, in UTF-16 units,
 * applied per entry by services/devicePolicyState.ts, never to a whole
 * request. The agent reports exactly the probes the server derived from
 * compliance rules (derivePolicyStateProbesFromRules, via
 * isAllowedPolicyRegistryProbe and isAllowedPolicyConfigProbe, skips any probe
 * over these limits), so an honest agent never sends a longer path or name; an
 * entry that has one is dropped. A value cannot be filtered that way (the
 * server cannot know how long it will be), so a longer value is stored cut to
 * its limit and marked truncated.
 *
 * - Registry: a key name is at most 255 characters and real policy keys are
 *   well under 300 in full (`HKLM\SOFTWARE\Policies\Microsoft\Windows\
 *   WindowsUpdate\AU` is 56); policy value names are short identifiers.
 *   Value data covers strings, joined multi-strings and hex-encoded binary up
 *   to 4 KiB, beyond which it is truncated. The type is the stored column's
 *   width; a longer type is not stored.
 * - Config: PATH_MAX on Linux is 4096. Collected keys come from a fixed list
 *   whose longest entry is under 40 characters, and the collected settings
 *   (sshd_config, login.defs, auditd.conf, sysctl) have short values.
 */
export const POLICY_STATE_REGISTRY_PATH_MAX_LENGTH = 1024;
export const POLICY_STATE_REGISTRY_VALUE_NAME_MAX_LENGTH = 512;
export const POLICY_STATE_REGISTRY_VALUE_DATA_MAX_LENGTH = 8192;
export const POLICY_STATE_REGISTRY_VALUE_TYPE_MAX_LENGTH = 64;
export const POLICY_STATE_CONFIG_FILE_PATH_MAX_LENGTH = 4096;
export const POLICY_STATE_CONFIG_KEY_MAX_LENGTH = 256;
export const POLICY_STATE_CONFIG_VALUE_MAX_LENGTH = 4096;
export const POLICY_STATE_COLLECTED_AT_MAX_LENGTH = 64;

/**
 * Rows one device may hold in each policy state table (registry, config), and
 * so also the most entries one request may carry. The server asks an org's
 * agents for at most MAX_POLICY_STATE_PROBES_PER_ORG (256) probes of each kind
 * and the agent reports each probe at most once, so an honest request carries
 * at most 256 entries. A complete collection replaces the device's rows; a
 * merge past the limit removes rows not in its report. Enforced in
 * services/devicePolicyState.ts.
 */
export const DEVICE_POLICY_STATE_ROW_LIMIT = 512;
