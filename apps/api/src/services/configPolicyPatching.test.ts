import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined),
}));

vi.mock('./sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../routes/patches/helpers', () => ({
  resolvePartnerIdForOrg: vi.fn(async (_orgId: string) => 'partner-1'),
}));

vi.mock('../db/schema', () => ({
  configurationPolicies: { id: 'id', name: 'name', orgId: 'org_id' },
  configPolicyFeatureLinks: {
    id: 'id',
    configPolicyId: 'config_policy_id',
    featureType: 'feature_type',
    featurePolicyId: 'feature_policy_id',
    inlineSettings: 'inline_settings',
  },
  configPolicyEffectiveFeatureLinks: {
    id: 'id',
    configPolicyId: 'config_policy_id',
    sourcePolicyId: 'source_policy_id',
    inherited: 'inherited',
    featureType: 'feature_type',
    featurePolicyId: 'feature_policy_id',
    inlineSettings: 'inline_settings',
  },
  configPolicyPatchSettings: {
    id: 'id',
    featureLinkId: 'feature_link_id',
    sources: 'sources',
    scheduleFrequency: 'schedule_frequency',
    scheduleTime: 'schedule_time',
    scheduleDayOfWeek: 'schedule_day_of_week',
    scheduleDayOfMonth: 'schedule_day_of_month',
    rebootPolicy: 'reboot_policy',
  },
  patchPolicies: {
    id: 'id',
    partnerId: 'partner_id',
    kind: 'kind',
    name: 'name',
    categoryRules: 'category_rules',
    autoApprove: 'auto_approve',
  },
}));

import {
  loadPolicyLocalPatchConfig,
  resolvePatchPolicyReference,
  listAllPatchInventory,
  normalizePatchInlineSettings,
  tryNormalizePatchInlineSettings,
  summarizePatchInventory,
  type PatchInventoryRow,
  type PatchReferenceClassification,
} from './configPolicyPatching';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { captureException } from './sentry';
import { resolvePartnerIdForOrg } from '../routes/patches/helpers';

function selectJoinLimitRows(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  return chain;
}

describe('normalizePatchInlineSettings', () => {
  it('passes valid input through', () => {
    const input = {
      sources: ['os', 'third_party'],
      scheduleFrequency: 'daily',
      scheduleTime: '03:00',
      scheduleDayOfWeek: 'mon',
      scheduleDayOfMonth: 15,
      rebootPolicy: 'always',
      exclusiveWindowsUpdate: true,
    };

    const result = normalizePatchInlineSettings(input);

    expect(result.sources).toEqual(['os', 'third_party']);
    expect(result.scheduleFrequency).toBe('daily');
    expect(result.scheduleTime).toBe('03:00');
    expect(result.scheduleDayOfWeek).toBe('mon');
    expect(result.scheduleDayOfMonth).toBe(15);
    expect(result.rebootPolicy).toBe('always');
    expect(result.exclusiveWindowsUpdate).toBe(true);
  });

  it('returns defaults when given empty object', () => {
    const result = normalizePatchInlineSettings({});

    expect(result.sources).toEqual(['os']);
    expect(result.scheduleFrequency).toBe('weekly');
    expect(result.scheduleTime).toBe('02:00');
    expect(result.scheduleDayOfWeek).toBe('sun');
    expect(result.scheduleDayOfMonth).toBe(1);
    expect(result.rebootPolicy).toBe('if_required');
    // #1872: sole-patch-source enforcement is opt-in (off by default).
    expect(result.exclusiveWindowsUpdate).toBe(false);
  });

  it('returns defaults when given null', () => {
    const result = normalizePatchInlineSettings(null);

    expect(result.sources).toEqual(['os']);
    expect(result.scheduleFrequency).toBe('weekly');
  });

  it('returns defaults when given undefined', () => {
    const result = normalizePatchInlineSettings(undefined);

    expect(result.sources).toEqual(['os']);
    expect(result.rebootPolicy).toBe('if_required');
  });

  it('throws on truly invalid input where Zod parse fails', () => {
    // Invalid: sources must have at least 1 item, but `sources: []` fails min(1)
    expect(() =>
      normalizePatchInlineSettings({ sources: [] }),
    ).toThrow();
  });

  it('throws on invalid scheduleTime format', () => {
    expect(() =>
      normalizePatchInlineSettings({ scheduleTime: 'invalid' }),
    ).toThrow();
  });
});

describe('tryNormalizePatchInlineSettings', () => {
  it('returns valid: true for good input', () => {
    const result = tryNormalizePatchInlineSettings({
      sources: ['os'],
      scheduleFrequency: 'weekly',
      scheduleTime: '02:00',
      scheduleDayOfWeek: 'sun',
      scheduleDayOfMonth: 1,
      rebootPolicy: 'if_required',
    });

    expect(result.valid).toBe(true);
    expect(result.settings.sources).toEqual(['os']);
  });

  it('returns valid: false with defaults for garbage input', () => {
    const result = tryNormalizePatchInlineSettings({
      sources: [],
      scheduleTime: 'not-a-time',
    });

    expect(result.valid).toBe(false);
    // Falls back to parse({}) which gives defaults
    expect(result.settings.sources).toEqual(['os']);
    expect(result.settings.scheduleFrequency).toBe('weekly');
    expect(result.settings.scheduleTime).toBe('02:00');
    expect(result.settings.rebootPolicy).toBe('if_required');
  });

  it('returns valid: true with defaults when given empty object', () => {
    const result = tryNormalizePatchInlineSettings({});

    expect(result.valid).toBe(true);
    expect(result.settings.sources).toEqual(['os']);
  });

  it('returns valid: true with defaults when given null', () => {
    const result = tryNormalizePatchInlineSettings(null);

    expect(result.valid).toBe(true);
    expect(result.settings.sources).toEqual(['os']);
  });

  it('strips the retired policy-level approval keys instead of rejecting them (#8188)', () => {
    const result = tryNormalizePatchInlineSettings({
      autoApprove: true,
      autoApproveSeverities: [],
      autoApproveDeferralDays: 5,
      apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
    });

    expect(result.valid).toBe(true);
    for (const key of ['autoApprove', 'autoApproveSeverities', 'autoApproveDeferralDays', 'apps']) {
      expect(result.settings).not.toHaveProperty(key);
    }
  });
});

describe('loadPolicyLocalPatchConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds settings from the relational row and ignores retired keys in the stored JSON (#8188)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      configPolicyId: 'policy-1',
      configPolicyName: 'Policy 1',
      orgId: 'org-1',
      featureLinkId: 'link-1',
      featurePolicyId: null,
      storedInlineSettings: {
        sources: ['third_party'],
        autoApprove: true,
        autoApproveSeverities: ['critical'],
        autoApproveDeferralDays: 5,
        apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
      },
      patchSettings: {
        sources: ['os'],
        scheduleFrequency: 'daily',
        scheduleTime: '03:00',
        scheduleDayOfWeek: 'mon',
        scheduleDayOfMonth: 10,
        rebootPolicy: 'if_required',
      },
    }]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-1');

    expect(result?.settings.sources).toEqual(['os']);
    expect(result?.settings.scheduleTime).toBe('03:00');
    for (const key of ['autoApprove', 'autoApproveSeverities', 'autoApproveDeferralDays', 'apps']) {
      expect(result?.settings).not.toHaveProperty(key);
    }
  });

  // #8030: the columns must reach the effective settings, and an invalid stored
  // value must be dropped (and reported) rather than failing the whole policy.
  const promptRow = (prompt: Record<string, unknown>) => ({
    configPolicyId: 'policy-1',
    configPolicyName: 'Policy 1',
    orgId: 'org-1',
    featureLinkId: 'link-1',
    featurePolicyId: null,
    storedInlineSettings: {},
    patchSettings: {
      sources: ['os'],
      scheduleFrequency: 'daily',
      scheduleTime: '03:00',
      scheduleDayOfWeek: 'mon',
      scheduleDayOfMonth: 10,
      rebootPolicy: 'if_required',
      rebootPromptTitle: null,
      rebootPromptBody: null,
      rebootPromptButton: null,
      ...prompt,
    },
  });

  it('surfaces the restart-prompt text columns (#8030)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([promptRow({
      rebootPromptTitle: 'Neustart', rebootPromptBody: 'In {{countdown}}', rebootPromptButton: 'Jetzt',
    })]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-1');

    expect(result?.settings.rebootPromptTitle).toBe('Neustart');
    expect(result?.settings.rebootPromptBody).toBe('In {{countdown}}');
    expect(result?.settings.rebootPromptButton).toBe('Jetzt');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('drops an invalid stored prompt column instead of failing the policy load (#8030)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([promptRow({
      rebootPromptTitle: 'Neustart', rebootPromptBody: 'Hi <b>', rebootPromptButton: 'x'.repeat(41),
    })]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-1');

    expect(result?.settings.rebootPromptTitle).toBe('Neustart');
    expect(result?.settings.rebootPromptBody).toBeNull();
    expect(result?.settings.rebootPromptButton).toBeNull();
    expect(result?.settings.scheduleTime).toBe('03:00');
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it('surfaces exclusiveWindowsUpdate from the normalized column (#1872)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      configPolicyId: 'policy-1',
      configPolicyName: 'Policy 1',
      orgId: 'org-1',
      featureLinkId: 'link-1',
      featurePolicyId: null,
      storedInlineSettings: { sources: ['os'] },
      patchSettings: {
        sources: ['os'],
        scheduleFrequency: 'weekly',
        scheduleTime: '02:00',
        scheduleDayOfWeek: 'sun',
        scheduleDayOfMonth: 1,
        rebootPolicy: 'if_required',
        exclusiveWindowsUpdate: true,
      },
    }]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-1');

    expect(result?.settings.exclusiveWindowsUpdate).toBe(true);
  });

  it('surfaces rebootSuspendBitLocker from the normalized column (#12321)', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      configPolicyId: 'policy-1',
      configPolicyName: 'Policy 1',
      orgId: 'org-1',
      featureLinkId: 'link-1',
      featurePolicyId: null,
      storedInlineSettings: { sources: ['os'] },
      patchSettings: {
        sources: ['os'],
        scheduleFrequency: 'weekly',
        scheduleTime: '02:00',
        scheduleDayOfWeek: 'sun',
        scheduleDayOfMonth: 1,
        rebootPolicy: 'if_required',
        rebootSuspendBitLocker: true,
      },
    }]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-1');

    expect(result?.settings.rebootSuspendBitLocker).toBe(true);
  });

  it('falls back to defaults with a warn and Sentry report when inline JSON is malformed and no patchSettings row exists', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      configPolicyId: 'policy-3',
      configPolicyName: 'Policy 3',
      orgId: 'org-1',
      featureLinkId: 'link-3',
      featurePolicyId: null,
      storedInlineSettings: {
        sources: [], // fails min(1)
      },
      patchSettings: null,
    }]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-3');

    // Pins the lenient contract: malformed JSON + no normalized row -> defaults.
    expect(result?.settings.sources).toEqual(['os']);
    expect(result?.settings.scheduleFrequency).toBe('weekly');

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Stored patch inline settings failed validation')
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('policy-3'));
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureException).mock.calls[0]?.[0]).toBeInstanceOf(Error);

    warnSpy.mockRestore();
  });

  it('returns null (fail-closed) when resolvePartnerIdForOrg returns null — orphaned org', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(resolvePartnerIdForOrg).mockResolvedValueOnce(null);

    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      configPolicyId: 'policy-orphan',
      configPolicyName: 'Orphan Policy',
      orgId: 'orphan-org',
      featureLinkId: 'link-orphan',
      featurePolicyId: 'some-ring-id',
      storedInlineSettings: { sources: ['os'] },
      patchSettings: null,
    }]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-orphan');

    // Must return null — not throw a 22P02 uuid error
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('orphaned org has no partner'),
      expect.objectContaining({ orgId: 'orphan-org', configPolicyId: 'policy-orphan' })
    );

    warnSpy.mockRestore();
  });

  it('does not warn or capture when stored inline settings are valid', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      configPolicyId: 'policy-5',
      configPolicyName: 'Policy 5',
      orgId: 'org-1',
      featureLinkId: 'link-5',
      featurePolicyId: null,
      storedInlineSettings: {
        sources: ['os', 'third_party'],
        // Retired keys left in old documents are stripped silently.
        autoApproveDeferralDays: 3,
        apps: [{ source: 'custom', packageId: 'corp-tool', action: 'block' }],
      },
      patchSettings: null,
    }]) as any);

    const result = await loadPolicyLocalPatchConfig('policy-5');

    expect(result?.settings.sources).toEqual(['os', 'third_party']);
    expect(result?.settings).not.toHaveProperty('apps');
    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });
});

describe('summarizePatchInventory', () => {
  function makeRow(overrides: Partial<PatchInventoryRow> = {}): PatchInventoryRow {
    return {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Test Policy',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: null,
      classification: 'null',
      normalizedSettingsPresent: true,
      inlineSettingsValid: true,
      effectiveStatus: 'ok',
      ...overrides,
    };
  }

  it('categorizes rows by effective status', () => {
    const rows: PatchInventoryRow[] = [
      makeRow({ effectiveStatus: 'ok' }),
      makeRow({ effectiveStatus: 'ok' }),
      makeRow({ effectiveStatus: 'needs_repair' }),
      makeRow({ effectiveStatus: 'invalid_reference' }),
      makeRow({ effectiveStatus: 'invalid_reference' }),
      makeRow({ effectiveStatus: 'invalid_reference' }),
    ];

    const summary = summarizePatchInventory(rows);

    expect(summary.total).toBe(6);
    expect(summary.ok).toBe(2);
    expect(summary.needsRepair).toBe(1);
    expect(summary.invalidReference).toBe(3);
  });

  it('returns zeros for empty input', () => {
    const summary = summarizePatchInventory([]);

    expect(summary).toEqual({
      total: 0,
      ok: 0,
      needsRepair: 0,
      invalidReference: 0,
    });
  });

  it('handles all-ok rows', () => {
    const rows = [makeRow(), makeRow(), makeRow()];
    const summary = summarizePatchInventory(rows);

    expect(summary.total).toBe(3);
    expect(summary.ok).toBe(3);
    expect(summary.needsRepair).toBe(0);
    expect(summary.invalidReference).toBe(0);
  });
});

describe('listAllPatchInventory — null partner fail-closed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('classifies an orphaned-org row as missing_target without throwing a uuid error', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(resolvePartnerIdForOrg).mockResolvedValueOnce(null);

    // Simulate a single row returned from the DB scan
    const chain: any = {};
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => Promise.resolve([{
      configPolicyId: 'policy-inv-orphan',
      configPolicyName: 'Inventory Orphan',
      orgId: 'orphan-org',
      featureLinkId: 'link-inv-orphan',
      referencedTargetId: 'some-ring-uuid',
      storedInlineSettings: null,
      patchSettingsId: null,
    }]));
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const rows = await listAllPatchInventory();

    // Must not throw; orphaned org yields missing_target → invalid_reference
    expect(rows).toHaveLength(1);
    expect(rows[0]!.classification).toBe('missing_target');
    expect(rows[0]!.effectiveStatus).toBe('invalid_reference');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('orphaned org has no partner'),
      expect.objectContaining({ orgId: 'orphan-org' })
    );

    warnSpy.mockRestore();
  });
});

describe('ring resolution classification values', () => {
  // These tests verify that all five classification values are valid
  // and can be used in PatchInventoryRow objects.
  const classifications: PatchReferenceClassification[] = [
    'valid_ring',
    'legacy_patch_policy',
    'config_policy_uuid',
    'missing_target',
    'null',
  ];

  it.each(classifications)('classification "%s" is a valid PatchReferenceClassification', (classification) => {
    const row = {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Test Policy',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: classification === 'null' ? null : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      classification,
      normalizedSettingsPresent: true,
      inlineSettingsValid: true,
      effectiveStatus: 'ok' as const,
    } satisfies PatchInventoryRow;

    expect(row.classification).toBe(classification);
  });

  it('valid_ring results in ok when settings present and valid', () => {
    const row: PatchInventoryRow = {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Ring Policy',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      classification: 'valid_ring',
      normalizedSettingsPresent: true,
      inlineSettingsValid: true,
      effectiveStatus: 'ok',
    };

    const summary = summarizePatchInventory([row]);
    expect(summary.ok).toBe(1);
    expect(summary.invalidReference).toBe(0);
  });

  it('legacy_patch_policy results in invalid_reference', () => {
    const row: PatchInventoryRow = {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Legacy Policy',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      classification: 'legacy_patch_policy',
      normalizedSettingsPresent: true,
      inlineSettingsValid: true,
      effectiveStatus: 'invalid_reference',
    };

    const summary = summarizePatchInventory([row]);
    expect(summary.invalidReference).toBe(1);
    expect(summary.ok).toBe(0);
  });

  it('config_policy_uuid results in invalid_reference', () => {
    const row: PatchInventoryRow = {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Config UUID Policy',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      classification: 'config_policy_uuid',
      normalizedSettingsPresent: true,
      inlineSettingsValid: true,
      effectiveStatus: 'invalid_reference',
    };

    const summary = summarizePatchInventory([row]);
    expect(summary.invalidReference).toBe(1);
  });

  it('missing_target results in invalid_reference', () => {
    const row: PatchInventoryRow = {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Missing Target',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      classification: 'missing_target',
      normalizedSettingsPresent: true,
      inlineSettingsValid: true,
      effectiveStatus: 'invalid_reference',
    };

    const summary = summarizePatchInventory([row]);
    expect(summary.invalidReference).toBe(1);
  });

  it('null classification with missing normalized settings results in needs_repair', () => {
    const row: PatchInventoryRow = {
      configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      configPolicyName: 'Needs Repair',
      orgId: '11111111-1111-1111-1111-111111111111',
      featureLinkId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      referencedTargetId: null,
      classification: 'null',
      normalizedSettingsPresent: false,
      inlineSettingsValid: true,
      effectiveStatus: 'needs_repair',
    };

    const summary = summarizePatchInventory([row]);
    expect(summary.needsRepair).toBe(1);
  });
});

// #7647: the ring read runs in the caller's own connection whenever its RLS
// context can see the partner (own-partner SELECT branch on patch_policies),
// so the device Patches tab never holds a second pooled connection.
describe('resolvePatchPolicyReference — connection discipline (#7647)', () => {
  const RING_ROW = {
    id: 'ring-1', kind: 'ring', name: 'Pilot', enabled: true, categoryRules: [],
    categories: [], excludeCategories: [], autoApprove: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentDbAccessContext).mockReset();
  });

  it('reads in place for an org-scoped context whose own partner is the ring partner', async () => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [], currentPartnerId: 'partner-1',
    } as any);
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([RING_ROW]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result).toMatchObject({ classification: 'valid_ring', ringId: 'ring-1', ringName: 'Pilot' });
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('keeps the system escape when the context cannot see the ring partner', async () => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [], currentPartnerId: 'partner-OTHER',
    } as any);
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([RING_ROW]) as any);

    await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
  });
});

// #8184 W01: the resolver carries the ring's per-app block/pin rules.
describe('resolvePatchPolicyReference — ring appRules (#8184)', () => {
  const ringRow = (appRules: unknown) => ({
    id: 'ring-1', kind: 'ring', name: 'Pilot', enabled: true, categoryRules: [],
    categories: [], excludeCategories: [], autoApprove: {}, appRules,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentDbAccessContext).mockReset();
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [], currentPartnerId: 'partner-1',
    } as any);
  });

  it('valid_ring returns the ring rules, stripped of display-only fields', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([ringRow([
      { source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' },
      { source: 'custom', packageId: 'acme.tool', action: 'pin', pinnedVersion: '1.2.3' },
    ])]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.classification).toBe('valid_ring');
    expect(result.appRules).toEqual([
      { source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' },
      { source: 'custom', packageId: 'acme.tool', action: 'pin', pinnedVersion: '1.2.3' },
    ]);
  });

  it('valid_ring coerces an identifiable malformed rule (pin without version) to block, with a warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([ringRow([
      { source: 'third_party', packageId: 'x', action: 'pin' },
    ])]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.appRules).toEqual([{ source: 'third_party', packageId: 'x', action: 'block' }]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('coercing malformed app rule to block (fail-closed)'),
      expect.any(String)
    );
    warnSpy.mockRestore();
  });

  it('valid_ring drops a rule with no usable identity, loudly', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([ringRow([
      { action: 'block' },
      { source: 'third_party', packageId: 'keep.me', action: 'block' },
    ])]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.appRules).toEqual([{ source: 'third_party', packageId: 'keep.me', action: 'block' }]);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('dropping malformed app rule with unusable identity'),
    }));
    warnSpy.mockRestore();
  });

  it('valid_ring with a non-array app_rules value yields no ring rules and reports it', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([ringRow({ nope: true })]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.appRules).toEqual([]);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('malformed app_rules'),
    }));
    warnSpy.mockRestore();
  });

  it('null classification returns no ring rules', async () => {
    expect((await resolvePatchPolicyReference('partner-1', null)).appRules).toEqual([]);
    expect((await resolvePatchPolicyReference(null, 'ring-1')).appRules).toEqual([]);
  });

  it('legacy_patch_policy returns no ring rules even if the row carries some', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([{
      ...ringRow([{ source: 'third_party', packageId: 'x', action: 'block' }]), kind: 'legacy',
    }]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.classification).toBe('legacy_patch_policy');
    expect(result.appRules).toEqual([]);
  });

  it('config_policy_uuid and missing_target return no ring rules', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectJoinLimitRows([]) as any)
      .mockReturnValueOnce(selectJoinLimitRows([{ id: 'ring-1' }]) as any);
    const cfg = await resolvePatchPolicyReference('partner-1', 'ring-1');
    expect(cfg.classification).toBe('config_policy_uuid');
    expect(cfg.appRules).toEqual([]);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectJoinLimitRows([]) as any)
      .mockReturnValueOnce(selectJoinLimitRows([]) as any);
    const missing = await resolvePatchPolicyReference('partner-1', 'ring-1');
    expect(missing.classification).toBe('missing_target');
    expect(missing.appRules).toEqual([]);
  });
});

// #14133: the ring's two outcome switches reach the evaluator through the
// resolution. The columns are NOT NULL DEFAULT true; a row read without them
// (a pre-migration shape) still means on.
describe('resolvePatchPolicyReference — ring outcome switches (#14133)', () => {
  const ringRow = (o: Record<string, unknown> = {}) => ({
    id: 'ring-1', kind: 'ring', name: 'Pilot', enabled: true, categoryRules: [],
    categories: [], excludeCategories: [], autoApprove: {}, appRules: [], ...o,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentDbAccessContext).mockReset();
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [], currentPartnerId: 'partner-1',
    } as any);
  });

  it('valid_ring carries both switches off the ring row', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([ringRow({
      holdFailingVersions: false, restorePreviousOnMissing: true,
    })]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.classification).toBe('valid_ring');
    expect(result.holdFailingVersions).toBe(false);
    expect(result.restorePreviousOnMissing).toBe(true);
    const projection = vi.mocked(db.select).mock.calls[0]![0] as Record<string, unknown>;
    expect(projection).toHaveProperty('holdFailingVersions');
    expect(projection).toHaveProperty('restorePreviousOnMissing');
  });

  it('a row read without the switches resolves both to true', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([ringRow()]) as any);
    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');
    expect(result.holdFailingVersions).toBe(true);
    expect(result.restorePreviousOnMissing).toBe(true);
  });

  it('no usable ring resolves both switches to true', async () => {
    const result = await resolvePatchPolicyReference('partner-1', null);
    expect(result.classification).toBe('null');
    expect(result.holdFailingVersions).toBe(true);
    expect(result.restorePreviousOnMissing).toBe(true);
  });
});

// #8678: ring DELETE is a soft delete (enabled = false). The ring picker and
// GET /update-rings hide such a ring, so the resolver must not keep enforcing
// it either: it is an invalid reference and the policy's patching is held.
describe('resolvePatchPolicyReference — disabled (soft-deleted) ring (#8678)', () => {
  const DISABLED_RING_ROW = {
    id: 'ring-1', kind: 'ring', name: 'Pilot', enabled: false,
    categoryRules: [{ category: 'security', autoApprove: true }],
    categories: ['security'], excludeCategories: ['drivers'],
    autoApprove: { enabled: true, severities: ['critical'] },
    appRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentDbAccessContext).mockReset();
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      accessiblePartnerIds: [], currentPartnerId: 'partner-1',
    } as any);
  });

  it('classifies a disabled ring as disabled_ring, invalid, with none of its config', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([DISABLED_RING_ROW]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result).toEqual({
      classification: 'disabled_ring',
      valid: false,
      ringId: null,
      ringName: null,
      categoryRules: [],
      categories: [],
      excludeCategories: [],
      autoApprove: {},
      appRules: [],
      featureUpdates: { mode: 'block' },
      holdFailingVersions: true,
      restorePreviousOnMissing: true,
    });
  });

  it('fails closed when the row carries no enabled flag at all', async () => {
    const { enabled: _enabled, ...noFlag } = DISABLED_RING_ROW;
    vi.mocked(db.select).mockReturnValueOnce(selectJoinLimitRows([noFlag]) as any);

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result.classification).toBe('disabled_ring');
    expect(result.valid).toBe(false);
  });

  it('an enabled ring still resolves as valid_ring', async () => {
    vi.mocked(db.select).mockReturnValueOnce(
      selectJoinLimitRows([{ ...DISABLED_RING_ROW, enabled: true }]) as any,
    );

    const result = await resolvePatchPolicyReference('partner-1', 'ring-1');

    expect(result).toMatchObject({ classification: 'valid_ring', valid: true, ringId: 'ring-1' });
  });

  it('reports a policy linked to a disabled ring as invalid_reference in the inventory', async () => {
    const chain: any = {};
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => Promise.resolve([{
      configPolicyId: 'policy-disabled-ring',
      configPolicyName: 'Linked to a deleted ring',
      orgId: 'org-1',
      partnerId: null,
      featureLinkId: 'link-disabled-ring',
      referencedTargetId: 'ring-1',
      storedInlineSettings: {},
      patchSettingsId: 'settings-1',
    }]));
    vi.mocked(db.select)
      .mockReturnValueOnce(chain)
      .mockReturnValueOnce(selectJoinLimitRows([DISABLED_RING_ROW]) as any);

    const rows = await listAllPatchInventory();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ classification: 'disabled_ring', effectiveStatus: 'invalid_reference' });
  });
});
