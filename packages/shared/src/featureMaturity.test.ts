import { describe, expect, it } from 'vitest';
import {
  BETA_FEATURE_KEYS,
  DOCS_ONLY_FEATURE_KEYS,
  FEATURE_KEYS,
  FEATURE_MATURITY,
  HIDDEN_FEATURE_KEYS,
  PARTNER_PREVIEWABLE_FEATURE_KEYS,
  PREVIEW_FEATURES_ENV,
  effectivePreviewKeys,
  featureLabel,
  featureMaturity,
  isFeatureAvailable,
  isFeatureKey,
  isHiddenFeatureKey,
  isPartnerPreviewable,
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
    expect(Object.keys(FEATURE_MATURITY)).toHaveLength(53);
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

describe('partner-previewable keys', () => {
  it('PARTNER_PREVIEWABLE_FEATURE_KEYS is a duplicate-free subset of HIDDEN_FEATURE_KEYS in registry order', () => {
    expect(Object.isFrozen(PARTNER_PREVIEWABLE_FEATURE_KEYS)).toBe(true);
    expect(new Set(PARTNER_PREVIEWABLE_FEATURE_KEYS).size).toBe(PARTNER_PREVIEWABLE_FEATURE_KEYS.length);
    for (const key of PARTNER_PREVIEWABLE_FEATURE_KEYS) expect(HIDDEN_FEATURE_KEYS).toContain(key);
    expect([...PARTNER_PREVIEWABLE_FEATURE_KEYS]).toEqual(
      HIDDEN_FEATURE_KEYS.filter((key) => PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key)),
    );
    expect(barrel.PARTNER_PREVIEWABLE_FEATURE_KEYS).toBe(PARTNER_PREVIEWABLE_FEATURE_KEYS);
  });

  it('the new device list (device_list_v2) is generally available: no registry entry, not previewable (#13852 W3a4)', () => {
    expect(isFeatureKey('device_list_v2')).toBe(false);
    expect(isPartnerPreviewable('device_list_v2')).toBe(false);
    expect(PARTNER_PREVIEWABLE_FEATURE_KEYS as readonly string[]).not.toContain('device_list_v2');
    // A stored grant left over from the preview adds nothing.
    expect(effectivePreviewKeys([], ['device_list_v2'])).toEqual([]);
  });

  it('the viewer display picker (remote_multi_monitor) is generally available: no registry entry, not previewable (#15033)', () => {
    expect(isFeatureKey('remote_multi_monitor')).toBe(false);
    expect(featureMaturity('remote_multi_monitor')).toBe('ga');
    expect(isPartnerPreviewable('remote_multi_monitor')).toBe(false);
    // A stored grant left over from the preview adds nothing, and takes nothing from the others.
    expect(effectivePreviewKeys([], ['remote_multi_monitor'])).toEqual([]);
    expect(effectivePreviewKeys([], ['remote_multi_monitor', 'asset_circuits'])).toEqual(['asset_circuits']);
    // A server that still names it in BREEZE_PREVIEW_FEATURES keeps its other previews.
    expect(parsePreviewFeatures('remote_multi_monitor,asset_circuits')).toEqual({
      keys: ['asset_circuits'],
      ignored: ['remote_multi_monitor'],
    });
  });

  it('isPartnerPreviewable is false for beta, GA, unknown and prototype names', () => {
    for (const value of ['linux_agent', 'devices', 'toString', 'nope', '', null, undefined, 42]) {
      expect(isPartnerPreviewable(value)).toBe(false);
    }
    for (const key of PARTNER_PREVIEWABLE_FEATURE_KEYS) expect(isPartnerPreviewable(key)).toBe(true);
  });

  it('a hidden key that is not listed is not partner-previewable and is never added from a grant', () => {
    const unlisted = HIDDEN_FEATURE_KEYS.filter((key) => !PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key));
    expect(unlisted.length).toBeGreaterThan(0);
    for (const key of unlisted) {
      expect(isPartnerPreviewable(key)).toBe(false);
      // Default previewable list: a stored grant for an unlisted key adds nothing.
      expect(effectivePreviewKeys([], [key])).toEqual([]);
    }
  });

  it('effectivePreviewKeys adds granted keys that are hidden and previewable, deduped, in registry order', () => {
    expect(
      effectivePreviewKeys(['c2c_backup'], ['asset_circuits', 'linux_agent', 'nope'], ['asset_circuits']),
    ).toEqual(['c2c_backup', 'asset_circuits']);
    expect(effectivePreviewKeys(['c2c_backup'], ['asset_circuits', 'linux_agent', 'nope'], [])).toEqual([
      'c2c_backup',
    ]);
    // Registry order wins over input order; a key in both sets appears once; prototype names are not keys.
    expect(
      effectivePreviewKeys(
        ['asset_circuits'],
        ['asset_circuits', 'device_compare', 'toString'],
        ['device_compare', 'asset_circuits'],
      ),
    ).toEqual(['device_compare', 'asset_circuits']);
    // The default previewable list is PARTNER_PREVIEWABLE_FEATURE_KEYS.
    expect(effectivePreviewKeys([], new Set<string>(PARTNER_PREVIEWABLE_FEATURE_KEYS))).toEqual([
      ...PARTNER_PREVIEWABLE_FEATURE_KEYS,
    ]);
    expect(effectivePreviewKeys([], ['asset_circuits'])).toEqual(
      PARTNER_PREVIEWABLE_FEATURE_KEYS.includes('asset_circuits') ? ['asset_circuits'] : [],
    );
  });
});
