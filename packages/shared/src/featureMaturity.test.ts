import { describe, expect, it } from 'vitest';
import {
  BETA_FEATURE_KEYS,
  DOCS_ONLY_FEATURE_KEYS,
  FEATURE_KEYS,
  FEATURE_MATURITY,
  HIDDEN_FEATURE_KEYS,
  PREVIEW_FEATURES_ENV,
  featureLabel,
  featureMaturity,
  isFeatureAvailable,
  isFeatureKey,
  isHiddenFeatureKey,
  parsePreviewFeatures,
} from './featureMaturity';
import * as barrel from './index';

// Pinned on purpose: changing a key's maturity must change this list in the same PR.
const PINNED_HIDDEN = [
  'c2c_backup',
  'device_compare',
  'session_recording',
  'asset_circuits',
  'backup_client_encryption',
  'backup_vm_restore_new',
  'backup_instant_boot',
  'hp_warranty_collection',
  'remote_multi_monitor',
];

const PINNED_BETA = [
  'linux_agent',
  'patching_macos',
  'patching_linux',
  'remote_desktop_macos',
  'remote_desktop_linux',
  'remote_audio',
  'remote_prelogin',
  'backup_bare_metal',
  'backup_hyperv',
  'backup_mssql',
  'dr_plans',
  'backup_test_restore',
  'backup_sla',
  'backup_local_vault',
  'backup_provider_axcient',
  'backup_provider_dropsuite',
  'pam',
  'peripheral_control',
  'edr_framework',
  'user_risk',
  'security_incidents',
  'wisp',
  'ai_helpdesk',
  'ai_for_office',
  'mcp_oauth',
  'ai_analysis_runs',
  'knowledge_sources',
  'script_ai',
  'playbooks',
  'email_to_ticket',
  'accounting_xero',
  'psa_alert_tickets',
  'm365',
  'google_workspace',
  'analytics',
  'alert_correlations',
  'topology_map',
  'wol_policy',
  'proxy_dedicated_origin',
  'endpoint_messages',
  'agent_update_policy',
  'agent_rollback',
  'org_service_principals',
  'ha_scale_out',
  'extensions',
];

const PINNED_DOCS_ONLY = ['linux_agent', 'remote_audio', 'agent_rollback', 'org_service_principals', 'ha_scale_out'];

describe('feature maturity registry', () => {
  it('pins the hidden keys in registry order', () => {
    expect([...HIDDEN_FEATURE_KEYS]).toEqual(PINNED_HIDDEN);
  });

  it('pins the beta keys in registry order', () => {
    expect([...BETA_FEATURE_KEYS]).toEqual(PINNED_BETA);
  });

  it('lists every key exactly once across hidden and beta', () => {
    expect([...FEATURE_KEYS]).toEqual([...PINNED_HIDDEN, ...PINNED_BETA]);
    expect(Object.keys(FEATURE_MATURITY)).toHaveLength(54);
  });

  it('pins the docs-only keys, all of them beta', () => {
    expect([...DOCS_ONLY_FEATURE_KEYS]).toEqual(PINNED_DOCS_ONLY);
    for (const key of DOCS_ONLY_FEATURE_KEYS) expect(FEATURE_MATURITY[key]).toBe('beta');
  });

  it('uses snake_case keys only', () => {
    for (const key of FEATURE_KEYS) expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('freezes the derived key lists', () => {
    expect(Object.isFrozen(FEATURE_KEYS)).toBe(true);
    expect(Object.isFrozen(HIDDEN_FEATURE_KEYS)).toBe(true);
    expect(Object.isFrozen(BETA_FEATURE_KEYS)).toBe(true);
  });

  it('is exported from the root barrel', () => {
    expect(barrel.FEATURE_MATURITY).toBe(FEATURE_MATURITY);
    expect(barrel.parsePreviewFeatures).toBe(parsePreviewFeatures);
  });

  it('names the env var', () => {
    expect(PREVIEW_FEATURES_ENV).toBe('BREEZE_PREVIEW_FEATURES');
  });
});

describe('isFeatureKey / isHiddenFeatureKey / featureMaturity', () => {
  it('recognises registry keys only', () => {
    expect(isFeatureKey('dr_plans')).toBe(true);
    expect(isFeatureKey('asset_circuits')).toBe(true);
    expect(isFeatureKey('not_a_key')).toBe(false);
    expect(isFeatureKey(42)).toBe(false);
    expect(isFeatureKey(undefined)).toBe(false);
  });

  it('ignores prototype keys', () => {
    expect(isFeatureKey('toString')).toBe(false);
    expect(isFeatureKey('__proto__')).toBe(false);
    expect(isFeatureKey('hasOwnProperty')).toBe(false);
    expect(featureMaturity('constructor')).toBe('ga');
  });

  it('separates hidden from beta', () => {
    expect(isHiddenFeatureKey('asset_circuits')).toBe(true);
    expect(isHiddenFeatureKey('dr_plans')).toBe(false);
    expect(isHiddenFeatureKey('nope')).toBe(false);
  });

  it("returns 'ga' for anything not in the registry", () => {
    expect(featureMaturity('not_a_key')).toBe('ga');
    expect(featureMaturity('dr_plans')).toBe('beta');
    expect(featureMaturity('asset_circuits')).toBe('hidden');
  });
});

describe('parsePreviewFeatures', () => {
  it('returns nothing for empty input', () => {
    for (const raw of [undefined, null, '', '   ', ' , ,\n']) {
      expect(parsePreviewFeatures(raw)).toEqual({ keys: [], ignored: [] });
    }
  });

  it('splits on commas and whitespace, lower-cases, dedupes, registry order', () => {
    const parsed = parsePreviewFeatures('asset_circuits, C2C_BACKUP  asset_circuits');
    expect(parsed.keys).toEqual(['c2c_backup', 'asset_circuits']);
    expect(parsed.ignored).toEqual([]);
  });

  it('ignores beta, unknown and wildcard tokens in input order', () => {
    const parsed = parsePreviewFeatures('dr_plans,nope,*,all');
    expect(parsed.keys).toEqual([]);
    expect(parsed.ignored).toEqual(['dr_plans', 'nope', '*', 'all']);
  });

  it('dedupes ignored tokens', () => {
    expect(parsePreviewFeatures('nope NOPE,nope').ignored).toEqual(['nope']);
  });

  it('never throws on odd input', () => {
    expect(() => parsePreviewFeatures('toString,__proto__,\t\t')).not.toThrow();
    expect(parsePreviewFeatures('toString,__proto__').keys).toEqual([]);
  });
});

describe('isFeatureAvailable / featureLabel', () => {
  it('beta is always available', () => {
    expect(isFeatureAvailable('dr_plans', [])).toBe(true);
  });

  it('hidden is available only when previewed', () => {
    expect(isFeatureAvailable('asset_circuits', [])).toBe(false);
    expect(isFeatureAvailable('asset_circuits', ['c2c_backup'])).toBe(false);
    expect(isFeatureAvailable('asset_circuits', ['asset_circuits'])).toBe(true);
    expect(isFeatureAvailable('asset_circuits', new Set(['asset_circuits']))).toBe(true);
  });

  it('labels beta and previewed hidden keys as beta, hides the rest', () => {
    expect(featureLabel('dr_plans', [])).toBe('beta');
    expect(featureLabel('asset_circuits', ['asset_circuits'])).toBe('beta');
    expect(featureLabel('asset_circuits', [])).toBeNull();
  });
});
