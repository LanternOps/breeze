/**
 * Feature maturity registry. One entry per feature that is not generally available.
 *
 * Absent = GA. 'beta' = shipped with a Beta label. 'hidden' = unavailable unless the server
 * lists the key in BREEZE_PREVIEW_FEATURES (unsupported; it lifts the maturity restriction only:
 * permissions and operational flags still apply).
 *
 * Graduating a feature = delete its entry. Every `feature="<key>"` reference then fails to
 * compile, which is the point: the gates and badges go in the same PR.
 *
 * Browser-safe: no Node imports (the root barrel is bundled into the web app).
 */
export type Maturity = 'beta' | 'hidden';

export const FEATURE_MATURITY = {
  // hidden — whole surface
  c2c_backup: 'hidden',
  device_compare: 'hidden',
  session_recording: 'hidden',
  asset_circuits: 'hidden',
  // hidden — sub-surface
  backup_client_encryption: 'hidden',
  backup_vm_restore_new: 'hidden',
  backup_instant_boot: 'hidden',
  hp_warranty_collection: 'hidden',
  remote_multi_monitor: 'hidden',
  device_list_v2: 'hidden',
  // beta
  linux_agent: 'beta',
  patching_macos: 'beta',
  patching_linux: 'beta',
  remote_desktop_macos: 'beta',
  remote_desktop_linux: 'beta',
  remote_audio: 'beta',
  remote_prelogin: 'beta',
  backup_bare_metal: 'beta',
  backup_hyperv: 'beta',
  backup_mssql: 'beta',
  dr_plans: 'beta',
  backup_test_restore: 'beta',
  backup_sla: 'beta',
  backup_local_vault: 'beta',
  backup_provider_axcient: 'beta',
  backup_provider_dropsuite: 'beta',
  pam: 'beta',
  peripheral_control: 'beta',
  edr_framework: 'beta',
  user_risk: 'beta',
  security_incidents: 'beta',
  wisp: 'beta',
  ai_helpdesk: 'beta',
  ai_for_office: 'beta',
  mcp_oauth: 'beta',
  ai_analysis_runs: 'beta',
  knowledge_sources: 'beta',
  script_ai: 'beta',
  playbooks: 'beta',
  email_to_ticket: 'beta',
  accounting_xero: 'beta',
  psa_alert_tickets: 'beta',
  m365: 'beta',
  google_workspace: 'beta',
  analytics: 'beta',
  alert_correlations: 'beta',
  topology_map: 'beta',
  wol_policy: 'beta',
  proxy_dedicated_origin: 'beta',
  endpoint_messages: 'beta',
  agent_update_policy: 'beta',
  agent_rollback: 'beta',
  org_service_principals: 'beta',
  ha_scale_out: 'beta',
  extensions: 'beta',
} as const satisfies Readonly<Record<string, Maturity>>;

/** A non-GA feature. GA features have no key; there is no "all features" union on purpose. */
export type FeatureKey = keyof typeof FEATURE_MATURITY;
export type HiddenFeatureKey = {
  [K in FeatureKey]: (typeof FEATURE_MATURITY)[K] extends 'hidden' ? K : never;
}[FeatureKey];
export type BetaFeatureKey = Exclude<FeatureKey, HiddenFeatureKey>;

export const FEATURE_KEYS: readonly FeatureKey[] = Object.freeze(
  Object.keys(FEATURE_MATURITY) as FeatureKey[],
);
export const HIDDEN_FEATURE_KEYS: readonly HiddenFeatureKey[] = Object.freeze(
  FEATURE_KEYS.filter((key): key is HiddenFeatureKey => FEATURE_MATURITY[key] === 'hidden'),
);
export const BETA_FEATURE_KEYS: readonly BetaFeatureKey[] = Object.freeze(
  FEATURE_KEYS.filter((key): key is BetaFeatureKey => FEATURE_MATURITY[key] === 'beta'),
);

/** Beta keys with no web surface: docs badge only. Exempt from nav/page placement contracts. */
export const DOCS_ONLY_FEATURE_KEYS = [
  'linux_agent',
  'remote_audio',
  'agent_rollback',
  'org_service_principals',
  'ha_scale_out',
] as const satisfies readonly BetaFeatureKey[];

/**
 * Hidden keys a platform administrator may switch on for one partner (preview features per partner).
 * A key joins this list only in the PR that makes every check for it resolve the caller's partner;
 * `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts` enforces that. Registry order.
 */
export const PARTNER_PREVIEWABLE_FEATURE_KEYS: readonly HiddenFeatureKey[] = Object.freeze(
  ['device_compare', 'session_recording', 'asset_circuits', 'remote_multi_monitor', 'device_list_v2'] as HiddenFeatureKey[],
);

/** True for a hidden key listed in PARTNER_PREVIEWABLE_FEATURE_KEYS. Never true for a non-string. */
export function isPartnerPreviewable(value: unknown): value is HiddenFeatureKey {
  return isHiddenFeatureKey(value) && PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(value);
}

/**
 * Server-wide keys ∪ granted keys that are hidden and in `previewable`, deduped, in registry order.
 * A granted string that is not a hidden key, or not in `previewable`, is ignored.
 */
export function effectivePreviewKeys(
  serverWide: readonly HiddenFeatureKey[],
  granted: Iterable<string>,
  previewable: readonly HiddenFeatureKey[] = PARTNER_PREVIEWABLE_FEATURE_KEYS,
): HiddenFeatureKey[] {
  const on = new Set<string>(serverWide);
  for (const key of granted) {
    if (isHiddenFeatureKey(key) && previewable.includes(key)) on.add(key);
  }
  return HIDDEN_FEATURE_KEYS.filter((key) => on.has(key));
}

/** True for registry keys only. Own properties, so prototype names such as 'toString' are not keys. */
export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FEATURE_MATURITY, value);
}

export function isHiddenFeatureKey(value: unknown): value is HiddenFeatureKey {
  return isFeatureKey(value) && FEATURE_MATURITY[value] === 'hidden';
}

/** 'ga' for any string not in the registry. */
export function featureMaturity(key: string): Maturity | 'ga' {
  return isFeatureKey(key) ? FEATURE_MATURITY[key] : 'ga';
}

export const PREVIEW_FEATURES_ENV = 'BREEZE_PREVIEW_FEATURES' as const;

export interface ParsedPreviewFeatures {
  /** Hidden keys listed, deduped, in registry order. */
  readonly keys: readonly HiddenFeatureKey[];
  /** Tokens that are not a hidden key (unknown, beta, GA, '*', typos), in input order, deduped. */
  readonly ignored: readonly string[];
}

/**
 * Split on commas and whitespace, trim, lower-case, drop empties. No wildcard: '*' and 'all' are
 * ignored tokens. Never throws.
 */
export function parsePreviewFeatures(raw: string | null | undefined): ParsedPreviewFeatures {
  if (typeof raw !== 'string' || raw.trim() === '') return { keys: [], ignored: [] };
  const listed = new Set<string>();
  const ignored: string[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    const normalised = token.trim().toLowerCase();
    if (normalised === '') continue;
    if (isHiddenFeatureKey(normalised)) {
      listed.add(normalised);
    } else if (!ignored.includes(normalised)) {
      ignored.push(normalised);
    }
  }
  return { keys: HIDDEN_FEATURE_KEYS.filter((key) => listed.has(key)), ignored };
}

function includesKey(previewed: Iterable<string>, key: string): boolean {
  for (const entry of previewed) if (entry === key) return true;
  return false;
}

/**
 * The rule, shared by API and web. GA and beta: always true. Hidden: true only when previewed.
 * Callers still apply permissions and operational flags separately.
 */
export function isFeatureAvailable(key: FeatureKey, previewed: Iterable<string>): boolean {
  if (FEATURE_MATURITY[key] !== 'hidden') return true;
  return includesKey(previewed, key);
}

/** The label a surface shows: 'beta' for beta keys and for previewed hidden keys, else null. */
export function featureLabel(key: FeatureKey, previewed: Iterable<string>): 'beta' | null {
  return isFeatureAvailable(key, previewed) ? 'beta' : null;
}
