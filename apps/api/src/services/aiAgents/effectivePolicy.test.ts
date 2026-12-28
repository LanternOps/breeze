import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_AGENT_LIMIT_DEFAULTS, type AiAgentPolicy } from '@breeze/shared';
import { wispServiceNamesMatch } from '../wisp/serviceNameMatch';

const dbMockState = vi.hoisted(() => ({
  organizationRows: [] as unknown[],
  aiAgentRows: [] as unknown[][],
  budgetRows: [] as unknown[],
  ambientContext: undefined as { scope: string } | undefined,
  systemContextActive: false,
  order: [] as string[],
  selectedTables: [] as string[],
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        const tableName = (table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')];
        dbMockState.selectedTables.push(String(tableName));
        let rows: unknown[];

        if (tableName === 'organizations') {
          dbMockState.order.push(
            dbMockState.systemContextActive
              ? 'organizations:system'
              : 'organizations:outside-system',
          );
          rows = dbMockState.organizationRows;
        } else if (tableName === 'ai_agents') {
          rows = dbMockState.aiAgentRows.shift() ?? [];
        } else if (tableName === 'ai_budgets') {
          rows = dbMockState.budgetRows;
        } else {
          throw new Error(`Unexpected table: ${String(tableName)}`);
        }

        return {
          where: vi.fn(() => ({
            limit: vi.fn(async () => rows),
          })),
        };
      }),
    })),
  },
  getCurrentDbAccessContext: vi.fn(() => dbMockState.ambientContext),
  runOutsideDbContext: vi.fn((fn: () => unknown) => {
    dbMockState.order.push('runOutsideDbContext');
    return fn();
  }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    dbMockState.order.push('withSystemDbAccessContext');
    const previousContext = dbMockState.ambientContext;
    dbMockState.ambientContext = { scope: 'system' };
    dbMockState.systemContextActive = true;
    try {
      return await fn();
    } finally {
      dbMockState.systemContextActive = false;
      dbMockState.ambientContext = previousContext;
    }
  }),
}));

import {
  runOutsideDbContext,
  withSystemDbAccessContext,
} from '../../db';
import type { AuthContext } from '../../middleware/auth';
import {
  loadPartnerBaselineCeiling,
  loadPartnerBaselineKinds,
  mergeAgentPolicies,
  normalizeAgentPolicy,
  resolveEffectiveAgent,
  resolveEffectiveAgentSystem,
} from './effectivePolicy';

const PARTNER_USER_ID = '00000000-0000-4000-8000-000000000001';
const ORG_USER_ID = '00000000-0000-4000-8000-000000000002';
const PARTNER_ROLE_ID = '00000000-0000-4000-8000-000000000003';
const ORG_ROLE_ID = '00000000-0000-4000-8000-000000000004';
const ALERT_RULE_A = '00000000-0000-4000-8000-000000000005';
const SITE_A = '00000000-0000-4000-8000-000000000006';
const GROUP_A = '00000000-0000-4000-8000-000000000007';
const GROUP_B = '00000000-0000-4000-8000-000000000008';
const ORG_ID = '00000000-0000-4000-8000-000000000009';
const PARTNER_ID = '00000000-0000-4000-8000-000000000010';
const PARTNER_AGENT_ID = '00000000-0000-4000-8000-000000000011';
const ORG_AGENT_ID = '00000000-0000-4000-8000-000000000012';
const SCRIPT_A = '00000000-0000-4000-8000-000000000013';
const SCRIPT_B = '00000000-0000-4000-8000-000000000014';
const SCRIPT_C = '00000000-0000-4000-8000-000000000015';
const KEY_A = 'manage_services:restart';
const KEY_B = 'manage_services:stop';
const KEY_C = 'security_scan:quarantine';

// Agent tool grants W2 (#13236): today's AiAgentPolicy keys (snapshot v18).
const FROZEN_POLICY_KEYS: string[] = [
  'actAssets', 'cooldownSeconds', 'enabled', 'instructions', 'limits', 'mode', 'offeringId',
  'protectedResources', 'recipients', 'toolAllowlist', 'triggers',
];
const FROZEN_PROVENANCE_KEYS: string[] = FROZEN_POLICY_KEYS;

function policy(over: Partial<AiAgentPolicy> = {}): AiAgentPolicy {
  return {
    enabled: true,
    mode: 'act',
    toolAllowlist: ['run_script', 'manage_services:restart', 'disk_cleanup'],
    protectedResources: {
      services: ['MSSQLSERVER'],
      paths: [],
      registryKeys: [],
      deviceTags: [],
    },
    limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxDevicesPerRun: 10, maxRunsPerHour: 50 },
    triggers: {
      alertSeverities: ['critical', 'high', 'medium'],
      respectMaintenanceWindows: false,
    },
    recipients: { userIds: [PARTNER_USER_ID], roleIds: [PARTNER_ROLE_ID] },
    actAssets: { scriptIds: [] },
    instructions: 'partner says hi',
    cooldownSeconds: 300,
    ...over,
  };
}

function seedResolverRows(options: { partnerBaseline?: boolean } = {}): void {
  const { partnerBaseline = true } = options;
  const partner = {
    id: PARTNER_AGENT_ID,
    partnerId: PARTNER_ID,
    orgId: null,
    kind: 'triage',
    ...policy({
      toolAllowlist: ['run_script', 'disk_cleanup'],
      limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxDevicesPerRun: 10 },
    }),
  };
  const org = {
    id: ORG_AGENT_ID,
    partnerId: PARTNER_ID,
    orgId: ORG_ID,
    kind: 'triage',
    ...policy({
      mode: 'shadow',
      toolAllowlist: ['run_script'],
      limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxDevicesPerRun: 3 },
      cooldownSeconds: 600,
    }),
  };

  dbMockState.organizationRows = [{ id: ORG_ID, partnerId: PARTNER_ID }];
  dbMockState.aiAgentRows = [[org], partnerBaseline ? [partner] : []];
}

function withoutResolvedAt<T extends { resolvedAt: string }>(snapshot: T): Omit<T, 'resolvedAt'> {
  const { resolvedAt: _resolvedAt, ...rest } = snapshot;
  return rest;
}

const canAccessOrg = vi.fn(() => true);
const authStub = { canAccessOrg } as unknown as AuthContext;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  dbMockState.organizationRows = [];
  dbMockState.aiAgentRows = [];
  dbMockState.budgetRows = [];
  dbMockState.ambientContext = undefined;
  dbMockState.systemContextActive = false;
  dbMockState.order = [];
  dbMockState.selectedTables = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mergeAgentPolicies — tighten only', () => {
  it.each(['siteIds', 'deviceTags', 'deviceGroupIds', 'alertRuleIds', 'alertCategories', 'ticketCategories', 'anomalyTypes', 'metricNames'] as const)(
    'preserves an empty deny-all intersection for %s', (key) => {
      const partner = policy();
      const org = policy();
      partner.triggers = { ...partner.triggers, [key]: ['a'] };
      org.triggers = { ...org.triggers, [key]: ['b'] };
      expect(mergeAgentPolicies(partner, org).effective.triggers[key]).toEqual([]);
    },
  );

  it('uses the partner policy unchanged when there is no org override', () => {
    const partner = policy();
    const { effective, provenance } = mergeAgentPolicies(partner, null);

    expect(effective).toEqual(partner);
    for (const field of Object.keys(partner) as Array<keyof AiAgentPolicy>) {
      expect(provenance[field]).toBe('partner');
    }
  });

  it('applies the tightening rule for every policy field', () => {
    const partner = policy({
      enabled: false,
      mode: 'shadow',
      toolAllowlist: ['run_script', 'manage_services:restart'],
      protectedResources: {
        services: ['MSSQLSERVER'],
        paths: ['C:\\ProgramData\\Partner'],
        registryKeys: [],
        deviceTags: ['protected-partner'],
      },
      limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxDevicesPerRun: 10, maxRunsPerHour: 50 },
      triggers: {
        alertSeverities: ['critical', 'high'],
        alertRuleIds: [ALERT_RULE_A],
        deviceGroupIds: [GROUP_A, GROUP_B],
        deviceTags: ['server', 'database'],
        respectMaintenanceWindows: false,
      },
      recipients: { userIds: [PARTNER_USER_ID], roleIds: [PARTNER_ROLE_ID] },
      actAssets: { scriptIds: [SCRIPT_A, SCRIPT_B], supervisedActionKeys: [KEY_A, KEY_B] },
      cooldownSeconds: 300,
    });
    const org = policy({
      enabled: true,
      mode: 'act',
      toolAllowlist: ['run_script', 'file_operations:delete'],
      protectedResources: {
        services: ['Spooler'],
        paths: ['C:\\Windows'],
        registryKeys: ['HKLM\\Software\\Protected'],
        deviceTags: ['protected-org'],
      },
      limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxDevicesPerRun: 50, maxRunsPerHour: 5 },
      triggers: {
        alertSeverities: ['critical', 'medium'],
        siteIds: [SITE_A],
        deviceGroupIds: [GROUP_B],
        deviceTags: ['database', 'workstation'],
        respectMaintenanceWindows: true,
      },
      recipients: { userIds: [ORG_USER_ID], roleIds: [ORG_ROLE_ID] },
      actAssets: { scriptIds: [SCRIPT_B, SCRIPT_C], supervisedActionKeys: [KEY_B, KEY_C] },
      instructions: 'org says hi',
      cooldownSeconds: 60,
    });

    const { effective, provenance } = mergeAgentPolicies(partner, org);
    const expected: { [K in keyof AiAgentPolicy]: AiAgentPolicy[K] } = {
      enabled: false,
      mode: 'shadow',
      toolAllowlist: ['run_script'],
      protectedResources: {
        services: ['MSSQLSERVER', 'Spooler'],
        paths: ['C:\\ProgramData\\Partner', 'C:\\Windows'],
        registryKeys: ['HKLM\\Software\\Protected'],
        deviceTags: ['protected-partner', 'protected-org'],
      },
      limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxDevicesPerRun: 10, maxRunsPerHour: 5 },
      triggers: {
        alertSeverities: ['critical'],
        alertRuleIds: [ALERT_RULE_A],
        siteIds: [SITE_A],
        deviceGroupIds: [GROUP_B],
        deviceTags: ['database'],
        respectMaintenanceWindows: true,
      },
      recipients: {
        userIds: [PARTNER_USER_ID, ORG_USER_ID],
        roleIds: [PARTNER_ROLE_ID, ORG_ROLE_ID],
      },
      actAssets: { scriptIds: [SCRIPT_B], supervisedActionKeys: [KEY_B] },
      instructions:
        '[partner guidance]\npartner says hi\n[/partner guidance]\n\n' +
        '[organization guidance]\norg says hi\n[/organization guidance]',
      cooldownSeconds: 300,
      offeringId: null,
    };
    const expectedProvenance = {
      enabled: 'partner',
      mode: 'partner',
      offeringId: 'partner',
      toolAllowlist: 'merged',
      protectedResources: 'merged',
      limits: 'merged',
      triggers: 'merged',
      recipients: 'merged',
      actAssets: 'merged',
      instructions: 'merged',
      cooldownSeconds: 'partner',
    } as const satisfies Record<keyof AiAgentPolicy, 'partner' | 'org' | 'merged'>;

    for (const field of Object.keys(expected) as Array<keyof AiAgentPolicy>) {
      expect(effective[field], field).toEqual(expected[field]);
      expect(provenance[field], `${field} provenance`).toBe(expectedProvenance[field]);
    }
  });

  it('narrows ticketCategories/ticketPriorities by intersection, same convention as siteIds/deviceGroupIds (wave 6 PR 3, #3828)', () => {
    const partner = policy({
      triggers: {
        alertSeverities: ['critical', 'high'],
        ticketCategories: ['hardware', 'network', 'software'],
        ticketPriorities: ['high', 'urgent'],
        respectMaintenanceWindows: false,
      },
    });
    const org = policy({
      triggers: {
        alertSeverities: ['critical', 'high'],
        ticketCategories: ['network', 'software', 'billing'],
        ticketPriorities: ['high', 'normal'],
        respectMaintenanceWindows: false,
      },
    });

    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.ticketCategories).toEqual(['network', 'software']);
    expect(effective.triggers.ticketPriorities).toEqual(['high']);
  });

  it('narrows alertCategories by intersection and leaves it undefined when neither side sets it (AI patch agent W04, #5750)', () => {
    const partner = policy({
      triggers: { alertSeverities: ['critical', 'high'], alertCategories: ['patching', 'monitor'], respectMaintenanceWindows: false },
    });
    const org = policy({
      triggers: { alertSeverities: ['critical', 'high'], alertCategories: ['patching'], respectMaintenanceWindows: false },
    });
    expect(mergeAgentPolicies(partner, org).effective.triggers.alertCategories).toEqual(['patching']);
    expect(mergeAgentPolicies(policy(), policy()).effective.triggers.alertCategories).toBeUndefined();
  });

  it('ticketCategories/ticketPriorities stay undefined (unrestricted) when neither side sets them', () => {
    const partner = policy();
    const org = policy();

    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.ticketCategories).toBeUndefined();
    expect(effective.triggers.ticketPriorities).toBeUndefined();
  });

  it('the merge has no model string and no allowlist: the org offering wins, else the partner one (W08, #7606)', () => {
    const partner = policy({ offeringId: 'off-p' });
    const org = policy({ offeringId: 'off-o' });
    expect(mergeAgentPolicies(partner, org).effective.offeringId).toBe('off-o');
    expect(mergeAgentPolicies(partner, { ...org, offeringId: null }).effective.offeringId).toBe('off-p');
    expect(mergeAgentPolicies(partner, org).effective).not.toHaveProperty('model');
    expect(mergeAgentPolicies(partner, org).provenance).not.toHaveProperty('model');
  });

  it('normalizing a row that still carries the retired model column drops it (W08, #7606)', () => {
    const row = {
      enabled: false, mode: 'off' as const, toolAllowlist: [], protectedResources: {},
      limits: {}, triggers: {}, recipients: {}, actAssets: {}, instructions: null, cooldownSeconds: 900,
      offeringId: null, model: 'claude-legacy',
    };
    expect(normalizeAgentPolicy(row as never)).not.toHaveProperty('model');
  });

  // Agent tool grants W2 (#13236): `ai_agents.tool_capabilities_chosen` is a
  // picker record with no effect on authority. The resolvers read whole rows,
  // so the column reaches `normalizeAgentPolicy`; it must stop there.
  it('normalizing a row carrying toolCapabilitiesChosen drops it (agent tool grants W2, #13236)', () => {
    const row = {
      enabled: false, mode: 'off' as const, toolAllowlist: ['manage_tickets:create'], protectedResources: {},
      limits: {}, triggers: {}, recipients: {}, actAssets: {}, instructions: null, cooldownSeconds: 900,
      offeringId: null, toolCapabilitiesChosen: ['tickets'],
    };
    expect(normalizeAgentPolicy(row as never)).not.toHaveProperty('toolCapabilitiesChosen');
  });

  // Frozen at today's policy shape. A new key here is a policy-shape change
  // (and a snapshot-version question); the picker record must never be one.
  // This catches a shape change; T2.7 (aiAgentToolCapabilitiesChosen
  // integration test) proves the no-effect invariant through the real paths.
  // Every production caller merges `normalizeAgentPolicy(row)` output (the
  // resolvers, unattended eligibility, graduation, demote, promotion clone),
  // so the rows go through it here too: the no-override fast path returns the
  // partner policy object as given.
  it('the merge output and provenance keys are exactly today\'s (agent tool grants W2, #13236)', () => {
    const partnerRow = { ...policy(), offeringId: null, toolCapabilitiesChosen: ['tickets'] };
    const orgRow = { ...policy(), offeringId: null, toolCapabilitiesChosen: ['network'] };
    const merged = mergeAgentPolicies(normalizeAgentPolicy(partnerRow as never), normalizeAgentPolicy(orgRow as never));
    expect(Object.keys(merged.effective).sort()).toEqual(FROZEN_POLICY_KEYS);
    expect(Object.keys(merged.provenance).sort()).toEqual(FROZEN_PROVENANCE_KEYS);
    const partnerOnly = mergeAgentPolicies(normalizeAgentPolicy(partnerRow as never), null);
    expect(Object.keys(partnerOnly.effective).sort()).toEqual(FROZEN_POLICY_KEYS);
    expect(Object.keys(partnerOnly.provenance).sort()).toEqual(FROZEN_PROVENANCE_KEYS);
  });

  it('mergeLimits min-wins on maxActionsPerRun: partner 5 + org 2 -> 2', () => {
    const partner = policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxActionsPerRun: 5 } });
    const org = policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxActionsPerRun: 2 } });

    expect(mergeAgentPolicies(partner, org).effective.limits.maxActionsPerRun)
      .toBe(2);
  });

  it('mergeLimits min-wins on maxPolicyDecisionsPerDay: partner 50 + org 10 -> 10 (#3827)', () => {
    const partner = policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxPolicyDecisionsPerDay: 50 } });
    const org = policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxPolicyDecisionsPerDay: 10 } });

    expect(mergeAgentPolicies(partner, org).effective.limits.maxPolicyDecisionsPerDay)
      .toBe(10);
  });

  // AI model registry W03 (W02 handoff #5): the bound offering follows the
  // registry projection's rule — the org row's binding, else the partner
  // baseline's — and is NOT gated on the legacy ai_budgets.allowed_models list
  // (the run-time resolver re-checks it against the ai_agents permitted set).
  it('carries the bound offering: org binding wins, else the partner baseline, else null', () => {
    const partner = policy({ offeringId: 'off-partner' });
    const orgWins = mergeAgentPolicies(partner, policy({ offeringId: 'off-org' }));
    expect(orgWins.effective.offeringId).toBe('off-org');
    expect(orgWins.provenance.offeringId).toBe('org');
    expect(mergeAgentPolicies(partner, policy({ offeringId: null })).effective.offeringId)
      .toBe('off-partner');
    expect(mergeAgentPolicies(partner, null).effective.offeringId).toBe('off-partner');
    expect(mergeAgentPolicies(policy(), policy()).effective.offeringId).toBeNull();
  });

  it('normalizes the row\'s offering_id (null when unbound)', () => {
    const row = {
      enabled: false, mode: 'off' as const, toolAllowlist: [], protectedResources: {},
      limits: {}, triggers: {}, recipients: {}, actAssets: {}, instructions: null, cooldownSeconds: 900,
    };
    expect(normalizeAgentPolicy({ ...row, offeringId: 'off-1' }).offeringId).toBe('off-1');
    expect(normalizeAgentPolicy({ ...row, offeringId: null }).offeringId).toBeNull();
  });

  it('fills JSONB defaults when normalizing a sparse row', () => {
    const normalized = normalizeAgentPolicy({
      enabled: false,
      mode: 'off',
      toolAllowlist: [],
      protectedResources: {},
      limits: {},
      triggers: {},
      recipients: {},
      actAssets: {},
      instructions: null,
      cooldownSeconds: 900,
    });

    expect(normalized.limits).toEqual(AI_AGENT_LIMIT_DEFAULTS);
    expect(normalized.triggers.alertSeverities).toEqual(['critical', 'high']);
    expect(normalized.recipients).toEqual({ userIds: [], roleIds: [] });
    expect(normalized.actAssets).toEqual({ scriptIds: [], supervisedActionKeys: [] });
  });

  it('supervisedActionKeys narrows exactly like scriptIds: absent partner field, empty-partner-baseline stands alone', () => {
    // No org override at all (the `if (!org)` fast path): supervisedActionKeys
    // resolves to `[]`, NOT the partner's own list (C3, ceiling not grant).
    // Every other field on this fast path passes through the partner baseline
    // unchanged — scriptIds included — but supervisedActionKeys is a ceiling
    // (what an org MAY be granted), not a grant (what it HAS). Only an org
    // row is a grant; promotion is the only writer that adds a key to one,
    // demotion the only one that removes one. See mergeAgentPolicies'
    // `if (!org)` branch docstring for the full rationale.
    const partnerOnly = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [KEY_A] } });
    expect(mergeAgentPolicies(partnerOnly, null).effective.actAssets)
      .toEqual({ scriptIds: [], supervisedActionKeys: [] });

    // Org narrows: intersection, never union — org's KEY_C (not on the
    // partner baseline) is dropped.
    const partner = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [KEY_A, KEY_B] } });
    const org = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [KEY_B, KEY_C] } });
    expect(mergeAgentPolicies(partner, org).effective.actAssets)
      .toEqual({ scriptIds: [], supervisedActionKeys: [KEY_B] });

    // An empty partner baseline narrows the org to empty too — "never
    // policy-decidable" is the correct default, same as scriptIds/run_script.
    const emptyPartner = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [] } });
    const wideOrg = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [KEY_A] } });
    expect(mergeAgentPolicies(emptyPartner, wideOrg).effective.actAssets)
      .toEqual({ scriptIds: [], supervisedActionKeys: [] });

    // A row missing the key entirely (pre-this-deploy jsonb, no version bump)
    // merges as if it were an empty array, on either side.
    const legacyPartner = policy({ actAssets: { scriptIds: [] } });
    const orgWithKeys = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [KEY_A] } });
    expect(mergeAgentPolicies(legacyPartner, orgWithKeys).effective.actAssets)
      .toEqual({ scriptIds: [], supervisedActionKeys: [] });
  });

  it('toolAllowlist: an org row that scopes what the partner left bare keeps the scoped entries (not ∅)', () => {
    const partner = policy({ toolAllowlist: ['manage_services', 'run_script'] });
    const org = policy({ toolAllowlist: ['manage_services:restart', 'run_script'] });
    expect(mergeAgentPolicies(partner, org).effective.toolAllowlist)
      .toEqual(['run_script', 'manage_services:restart']);
  });

  // #6096 D5c. `minAnomalyScore` is a FLOOR ("only fire at or above this"), so
  // `Math.max` is the tighten-only rule here — the same direction as the
  // intersections above, spelled differently because the value is a threshold.
  it('minAnomalyScore: the stricter (higher) floor wins', () => {
    const partner = policy({ triggers: { ...policy().triggers, minAnomalyScore: 5 } });
    const org = policy({ triggers: { ...policy().triggers, minAnomalyScore: 3 } });
    expect(mergeAgentPolicies(partner, org).effective.triggers.minAnomalyScore)
      .toBe(5);
  });

  it('minAnomalyScore: an unset partner floor leaves the org floor intact', () => {
    const partner = policy();
    const org = policy({ triggers: { ...policy().triggers, minAnomalyScore: 3 } });
    expect(mergeAgentPolicies(partner, org).effective.triggers.minAnomalyScore)
      .toBe(3);
  });

  it('supervisedActionKeys: bare partner key is a ceiling over its actions', () => {
    const partner = policy({ actAssets: { scriptIds: [], supervisedActionKeys: ['manage_services'] } });
    const org = policy({ actAssets: { scriptIds: [], supervisedActionKeys: [KEY_A] } });
    expect(mergeAgentPolicies(partner, org).effective.actAssets.supervisedActionKeys)
      .toEqual([KEY_A]);
  });
});

// Wave 6 PR 4 follow-up (#3828) — conservative per-agent opt-in for anomaly
// admission. Deliberately NOT this file's usual tighten-only (AND/
// intersection) contract, and deliberately NOT "either layer true → true":
// only the ORG's own triggers row governs. See AiAgentTriggers.
// anomalyEnabled's docstring (packages/shared) for the full rationale.
describe('mergeAgentPolicies — anomalyEnabled conservative opt-in (wave-6-4 follow-up, #3828)', () => {
  it('a partner baseline alone can NEVER opt an org in: no org override at all, partner sets true -> effective is falsy', () => {
    const partner = policy({ triggers: { ...policy().triggers, anomalyEnabled: true } });
    const { effective } = mergeAgentPolicies(partner, null);

    expect(effective.triggers.anomalyEnabled).not.toBe(true);
  });

  it('org override present but does not set anomalyEnabled -> effective is falsy even when partner is true', () => {
    const partner = policy({ triggers: { ...policy().triggers, anomalyEnabled: true } });
    const org = policy(); // no anomalyEnabled key at all
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.anomalyEnabled).not.toBe(true);
  });

  it('org override explicitly sets anomalyEnabled: false -> effective is false even when partner is true', () => {
    const partner = policy({ triggers: { ...policy().triggers, anomalyEnabled: true } });
    const org = policy({ triggers: { ...policy().triggers, anomalyEnabled: false } });
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.anomalyEnabled).not.toBe(true);
  });

  it("the org's OWN override governs regardless of the partner's value: org true + partner false -> effective true", () => {
    const partner = policy({ triggers: { ...policy().triggers, anomalyEnabled: false } });
    const org = policy({ triggers: { ...policy().triggers, anomalyEnabled: true } });
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.anomalyEnabled).toBe(true);
  });

  it("the org's OWN override governs even when the partner never set it at all: org true + partner absent -> effective true", () => {
    const partner = policy(); // no anomalyEnabled key at all
    const org = policy({ triggers: { ...policy().triggers, anomalyEnabled: true } });
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.anomalyEnabled).toBe(true);
  });

  it('does not disturb the general "no org override -> effective === partner" invariant for every other field', () => {
    const partner = policy({ triggers: { ...policy().triggers, anomalyEnabled: true } });
    const { effective } = mergeAgentPolicies(partner, null);

    expect(effective).toEqual({ ...partner, triggers: { ...partner.triggers, anomalyEnabled: undefined } });
  });
});

// P2-4 Task A6 (#4191) — ticketAutonomousWrites gets the SAME conservative
// org-row-only opt-in rule as anomalyEnabled above (same docstring, same
// rationale: a partner-wide baseline row must never blanket-enable
// unattended ticket writes for every org under it). See
// AiAgentTriggers.ticketAutonomousWrites's docstring (packages/shared).
// AI-run helpdesk loop W03 (#4176, W00 C7): the ticket work-run stage gate is
// read from the org row only, exactly like ticketAutonomousWrites.
describe('mergeAgentPolicies — ticketWorkRuns org-row-only stage gate (W03 #4176)', () => {
  it('ticketWorkRuns is read from the org row only', () => {
    const on = policy({ triggers: { ...policy().triggers, ticketWorkRuns: true } });
    expect(mergeAgentPolicies(on, null).effective.triggers.ticketWorkRuns).toBeUndefined();
    expect(mergeAgentPolicies(on, policy()).effective.triggers.ticketWorkRuns).toBeUndefined();
    expect(mergeAgentPolicies(on, policy({ triggers: { ...policy().triggers, ticketWorkRuns: false } }))
      .effective.triggers.ticketWorkRuns).toBeUndefined();
    expect(mergeAgentPolicies(policy(), on).effective.triggers.ticketWorkRuns).toBe(true);
  });
});

// AI-run helpdesk loop W07 (#4176, W00 C7): the reply mode is read from the
// org row only. A partner baseline of `review` never applies, in either branch.
describe('mergeAgentPolicies — ticketReplyMode org-row-only (W07 #4176)', () => {
  it('a partner baseline of review never applies', () => {
    const partner = policy({ triggers: { ...policy().triggers, ticketReplyMode: 'review' } });
    expect(mergeAgentPolicies(partner, null).effective.triggers.ticketReplyMode).not.toBe('review');
    expect(mergeAgentPolicies(partner, policy()).effective.triggers.ticketReplyMode).not.toBe('review');
    expect(mergeAgentPolicies(partner, policy({ triggers: { ...policy().triggers, ticketReplyMode: 'draft' } }))
      .effective.triggers.ticketReplyMode).not.toBe('review');
  });
  it('only the org row turns review on', () => {
    const org = policy({ triggers: { ...policy().triggers, ticketReplyMode: 'review' } });
    expect(mergeAgentPolicies(policy(), org).effective.triggers.ticketReplyMode).toBe('review');
  });
});

describe('mergeAgentPolicies — ticketAutonomousWrites conservative opt-in (P2-4 #4191)', () => {
  it('a partner baseline alone can NEVER opt an org in: no org override at all, partner sets true -> effective is falsy', () => {
    const partner = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: true } });
    const { effective } = mergeAgentPolicies(partner, null);

    expect(effective.triggers.ticketAutonomousWrites).not.toBe(true);
  });

  it('org override present but does not set ticketAutonomousWrites -> effective is falsy even when partner is true', () => {
    const partner = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: true } });
    const org = policy(); // no ticketAutonomousWrites key at all
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.ticketAutonomousWrites).not.toBe(true);
  });

  it('org override explicitly sets ticketAutonomousWrites: false -> effective is false even when partner is true', () => {
    const partner = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: true } });
    const org = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: false } });
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.ticketAutonomousWrites).not.toBe(true);
  });

  it("the org's OWN override governs regardless of the partner's value: org true + partner false -> effective true", () => {
    const partner = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: false } });
    const org = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: true } });
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.ticketAutonomousWrites).toBe(true);
  });

  it("the org's OWN override governs even when the partner never set it at all: org true + partner absent -> effective true", () => {
    const partner = policy(); // no ticketAutonomousWrites key at all
    const org = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: true } });
    const { effective } = mergeAgentPolicies(partner, org);

    expect(effective.triggers.ticketAutonomousWrites).toBe(true);
  });

  it('does not disturb the general "no org override -> effective === partner" invariant for every other field', () => {
    const partner = policy({ triggers: { ...policy().triggers, ticketAutonomousWrites: true } });
    const { effective } = mergeAgentPolicies(partner, null);

    expect(effective).toEqual({
      ...partner,
      triggers: { ...partner.triggers, ticketAutonomousWrites: undefined },
    });
  });
});

// Wisp autonomy ladder W03b (#12956, wave map C6): partner AND org for the
// switch; partner entries matched by an org entry for the list. Unlike
// anomalyEnabled/ticketAutonomousWrites (org-row-only), BOTH layers must opt in.
describe('mergeAgentPolicies — Wisp acting fields (W03b, C6)', () => {
  const acts = (o: Partial<AiAgentPolicy['actAssets']>): Partial<AiAgentPolicy> =>
    ({ actAssets: { scriptIds: [], ...o } });

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [true, undefined, false],
    [undefined, true, false],
    [undefined, undefined, false],
  ] as const)('wispActAllowed partner=%s org=%s → %s', (p, o, expected) => {
    const partner = policy(acts(p === undefined ? {} : { wispActAllowed: p }));
    const org = policy(acts(o === undefined ? {} : { wispActAllowed: o }));
    expect(mergeAgentPolicies(partner, org).effective.actAssets.wispActAllowed === true).toBe(expected);
  });

  it('a partner value never blanket-enables an org: no org row → false and [], whatever the partner says', () => {
    const partner = policy(acts({ wispActAllowed: true, wispRestartServiceNames: ['Spooler', 'nginx'] }));
    const { effective } = mergeAgentPolicies(partner, null);
    expect(effective.actAssets.wispActAllowed).toBe(false);
    expect(effective.actAssets.wispRestartServiceNames).toEqual([]);
    // The partner object itself is untouched.
    expect(partner.actAssets.wispActAllowed).toBe(true);
  });

  it('an org row that says nothing does not inherit the partner\'s switch or list', () => {
    const partner = policy(acts({ wispActAllowed: true, wispRestartServiceNames: ['Spooler'] }));
    const { effective } = mergeAgentPolicies(partner, policy());
    expect(effective.actAssets.wispActAllowed).toBe(false);
    expect(effective.actAssets.wispRestartServiceNames).toEqual([]);
  });

  it('with no device rule, the list is the partner entries an org entry names exactly (after trim): the names listed under every rule', () => {
    const partner = policy(acts({ wispRestartServiceNames: ['Spooler', 'nginx', 'W32Time', 'sshd.service'] }));
    const org = policy(acts({ wispRestartServiceNames: ['spooler', 'W32Time', 'postgresql', 'SSHD.service', 'nginx.service'] }));
    expect(mergeAgentPolicies(partner, org).effective.actAssets.wispRestartServiceNames).toEqual(['W32Time']);
  });

  it('Windows rule: case-insensitive, in the partner\'s spelling', () => {
    const partner = policy(acts({ wispRestartServiceNames: ['Spooler', 'nginx', 'W32Time', 'sshd.service'] }));
    const org = policy(acts({ wispRestartServiceNames: ['spooler', 'W32Time', 'postgresql', 'SSHD.service'] }));
    expect(mergeAgentPolicies(partner, org, { wispServiceNameRule: 'case_insensitive' }).effective.actAssets.wispRestartServiceNames)
      .toEqual(['Spooler', 'W32Time', 'sshd.service']);
  });

  it('Linux rule: one `.service` removed on each side, then exact and case-sensitive', () => {
    const partner = policy(acts({ wispRestartServiceNames: ['nginx.service', 'Nginx', 'foo.service.service', 'sshd'] }));
    const org = policy(acts({ wispRestartServiceNames: ['nginx', 'foo.service', 'sshd.service'] }));
    expect(mergeAgentPolicies(partner, org, { wispServiceNameRule: 'systemd_unit' }).effective.actAssets.wispRestartServiceNames)
      .toEqual(['nginx.service', 'sshd']);
  });

  it('the effective list under a device rule names a service exactly when both raw lists do (the decision\'s question)', () => {
    const lists = [
      [['nginx.service'], ['nginx']],
      [['Nginx'], ['nginx']],
      [['foo.service.service'], ['foo.service']],
      [['Spooler'], ['SPOOLER']],
      [['W32Time', 'Spooler'], ['spooler']],
    ] as const;
    const services = ['nginx', 'nginx.service', 'Nginx', 'foo.service', 'foo.service.service', 'foo', 'spooler', 'Spooler', 'W32Time'];
    for (const rule of ['case_insensitive', 'systemd_unit', 'exact'] as const) {
      for (const [p, o] of lists) {
        const partner = policy(acts({ wispActAllowed: true, wispRestartServiceNames: [...p] }));
        const org = policy(acts({ wispActAllowed: true, wispRestartServiceNames: [...o] }));
        const merged = mergeAgentPolicies(partner, org, { wispServiceNameRule: rule }).effective.actAssets.wispRestartServiceNames ?? [];
        for (const service of services) {
          const both = p.some((n) => wispServiceNamesMatch(n, service, rule)) && o.some((n) => wispServiceNamesMatch(n, service, rule));
          expect(merged.some((n) => wispServiceNamesMatch(n, service, rule)), `${rule} ${p} ${o} ${service}`).toBe(both);
        }
      }
    }
  });

  it('a partner-only list resolves to [] and an org-only list resolves to []', () => {
    const listed = acts({ wispRestartServiceNames: ['Spooler'] });
    expect(mergeAgentPolicies(policy(listed), policy()).effective.actAssets.wispRestartServiceNames).toEqual([]);
    expect(mergeAgentPolicies(policy(), policy(listed)).effective.actAssets.wispRestartServiceNames).toEqual([]);
    expect(mergeAgentPolicies(policy(acts({ wispRestartServiceNames: [] })), policy(listed))
      .effective.actAssets.wispRestartServiceNames).toEqual([]);
  });

  it('is independent of mode and supervisedActionKeys: mode off and no keys leave both fields as merged', () => {
    const partner = policy({ mode: 'off', ...acts({ wispActAllowed: true, wispRestartServiceNames: ['Spooler'], supervisedActionKeys: [] }) });
    const org = policy({ mode: 'off', ...acts({ wispActAllowed: true, wispRestartServiceNames: ['Spooler'], supervisedActionKeys: [] }) });
    const { effective } = mergeAgentPolicies(partner, org);
    expect(effective.mode).toBe('off');
    expect(effective.actAssets.supervisedActionKeys).toEqual([]);
    expect(effective.actAssets.wispActAllowed).toBe(true);
    expect(effective.actAssets.wispRestartServiceNames).toEqual(['Spooler']);
  });

  it('allowing Wisp to act does not arm supervised keys or widen the mode', () => {
    const partner = policy({ mode: 'shadow', ...acts({ wispActAllowed: true, supervisedActionKeys: [KEY_A] }) });
    const org = policy({ mode: 'act', ...acts({ wispActAllowed: true }) });
    const { effective } = mergeAgentPolicies(partner, org);
    expect(effective.mode).toBe('shadow');
    expect(effective.actAssets.supervisedActionKeys).toEqual([]);
  });

  it('absent on both rows stays absent (a pre-W03b row reads as off / empty)', () => {
    expect(mergeAgentPolicies(policy(), policy()).effective.actAssets).toEqual({ scriptIds: [], supervisedActionKeys: [] });
    expect(mergeAgentPolicies(policy(), null).effective.actAssets).toEqual({ scriptIds: [] });
  });
});

describe('resolveEffectiveAgentSystem', () => {
  it('returns the same merged snapshot as the authorized resolver', async () => {
    seedResolverRows();
    const authorized = await resolveEffectiveAgent(authStub, ORG_ID, 'triage');
    expect(canAccessOrg).toHaveBeenCalledWith(ORG_ID);
    expect(authorized?.effective).toMatchObject({
      mode: 'shadow',
      toolAllowlist: ['run_script'],
      cooldownSeconds: 600,
    });
    expect(authorized?.effective.limits.maxDevicesPerRun).toBe(3);

    seedResolverRows();
    const system = await resolveEffectiveAgentSystem(ORG_ID, 'triage');

    expect(system).not.toBeNull();
    expect(withoutResolvedAt(system!)).toEqual(withoutResolvedAt(authorized!));
  });

  it('returns null without a partner baseline for both resolver variants', async () => {
    seedResolverRows({ partnerBaseline: false });
    await expect(resolveEffectiveAgentSystem(ORG_ID, 'triage')).resolves.toBeNull();

    seedResolverRows({ partnerBaseline: false });
    await expect(resolveEffectiveAgent(authStub, ORG_ID, 'triage')).resolves.toBeNull();
  });

  it('resolving the effective policy reads no ai_budgets row (W08, #7606)', async () => {
    seedResolverRows();
    await expect(resolveEffectiveAgentSystem(ORG_ID, 'triage')).resolves.not.toBeNull();
    expect(dbMockState.selectedTables).toContain('ai_agents');
    expect(dbMockState.selectedTables).not.toContain('ai_budgets');
  });

  it('does not touch the authorized resolver auth gate', async () => {
    seedResolverRows();

    await expect(resolveEffectiveAgentSystem(ORG_ID, 'triage')).resolves.not.toBeNull();

    expect(canAccessOrg).not.toHaveBeenCalled();
  });

  it('escapes ambient context before entering system context for all reads', async () => {
    seedResolverRows();

    await expect(resolveEffectiveAgentSystem(ORG_ID, 'triage')).resolves.not.toBeNull();

    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
    expect(dbMockState.order.slice(0, 3)).toEqual([
      'runOutsideDbContext',
      'withSystemDbAccessContext',
      'organizations:system',
    ]);
  });

  it('reuses an existing system context without holding another connection', async () => {
    seedResolverRows();
    dbMockState.ambientContext = { scope: 'system' };

    await expect(resolveEffectiveAgentSystem(ORG_ID, 'triage')).resolves.not.toBeNull();

    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });
});

describe('loadPartnerBaselineKinds (#4170)', () => {
  it('returns the empty set without querying when partnerId is null', async () => {
    const result = await loadPartnerBaselineKinds(null);

    expect(result).toEqual(new Set());
    expect(runOutsideDbContext).not.toHaveBeenCalled();
  });

  it('returns every kind with an active partner-wide row', async () => {
    dbMockState.aiAgentRows = [[{ kind: 'triage' }, { kind: 'patch' }]];

    const result = await loadPartnerBaselineKinds(PARTNER_ID);

    expect(result).toEqual(new Set(['triage', 'patch']));
  });

  it('returns the empty set when no partner-wide row exists for this partner', async () => {
    dbMockState.aiAgentRows = [[]];

    const result = await loadPartnerBaselineKinds(PARTNER_ID);

    expect(result).toEqual(new Set());
  });

  it('reads in the caller org context without escaping to system (#5199)', async () => {
    dbMockState.aiAgentRows = [[{ kind: 'triage' }]];
    dbMockState.ambientContext = { scope: 'organization' };

    const result = await loadPartnerBaselineKinds(PARTNER_ID);

    // ai_agents_partner_wide_select makes the row visible under the org's own
    // RLS; the real-Postgres proof is aiPartnerWideReadsRequestContext.
    expect(result).toEqual(new Set(['triage']));
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('skips the escalation when already inside a system context', async () => {
    dbMockState.aiAgentRows = [[{ kind: 'triage' }]];
    dbMockState.ambientContext = { scope: 'system' };

    const result = await loadPartnerBaselineKinds(PARTNER_ID);

    expect(result).toEqual(new Set(['triage']));
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });
});

describe('loadPartnerBaselineCeiling (Task 4, #5049)', () => {
  it('returns null without querying when partnerId is null', async () => {
    const result = await loadPartnerBaselineCeiling(null, 'triage');

    expect(result).toBeNull();
    expect(runOutsideDbContext).not.toHaveBeenCalled();
  });

  it('returns null when no active partner-wide row exists for this kind', async () => {
    dbMockState.aiAgentRows = [[]];

    const result = await loadPartnerBaselineCeiling(PARTNER_ID, 'triage');

    expect(result).toBeNull();
  });

  it('projects the toolAllowlist and supervisedActionKeys off the live baseline row', async () => {
    dbMockState.aiAgentRows = [[{
      toolAllowlist: ['manage_services', 'run_script:execute'],
      actAssets: { supervisedActionKeys: ['manage_services:restart'] },
    }]];

    const result = await loadPartnerBaselineCeiling(PARTNER_ID, 'triage');

    expect(result).toEqual({
      toolAllowlist: ['manage_services', 'run_script:execute'],
      supervisedActionKeys: ['manage_services:restart'],
      scriptIds: [],
    });
  });

  it('defaults supervisedActionKeys to empty and toolAllowlist to empty on a bare row', async () => {
    dbMockState.aiAgentRows = [[{ toolAllowlist: null, actAssets: {} }]];

    const result = await loadPartnerBaselineCeiling(PARTNER_ID, 'triage');

    expect(result).toEqual({ toolAllowlist: [], supervisedActionKeys: [], scriptIds: [] });
  });

  it('reads in the caller org context without escaping to system (#5199)', async () => {
    dbMockState.aiAgentRows = [[{ toolAllowlist: [], actAssets: {} }]];
    dbMockState.ambientContext = { scope: 'organization' };

    await loadPartnerBaselineCeiling(PARTNER_ID, 'triage');

    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('skips the escalation when already inside a system context', async () => {
    dbMockState.aiAgentRows = [[{ toolAllowlist: ['manage_services'], actAssets: {} }]];
    dbMockState.ambientContext = { scope: 'system' };

    const result = await loadPartnerBaselineCeiling(PARTNER_ID, 'triage');

    expect(result).toEqual({ toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] });
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });
});
