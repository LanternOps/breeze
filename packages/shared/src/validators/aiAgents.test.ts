import { describe, expect, it } from 'vitest';
import {
  AGENT_PICKER_FLOW_ENTRIES_MAX,
  AI_AGENT_TOOL_ALLOWLIST_MAX,
  AI_AGENT_TOOL_REF_MAX_LENGTH,
  aiAgentActAssetsSchema,
  aiAgentLimitsPatchSchema,
  aiAgentLimitsSchema,
  aiAgentPolicyFieldsSchema,
  aiAgentTriggersPatchSchema,
  aiAgentTriggersSchema,
  alertVerdictOutcomeSchema,
  analysisOutcomeSchema,
  createAiAgentSchema,
  previewAiAgentSchema,
  updateAiAgentSchema,
  aiAgentActAssetsPatchSchema,
  wispLiteralServiceNameSchema,
} from './aiAgents';
import { retiredAiModelFieldMessage } from './retiredAiModelFields';
import {
  AI_AGENT_KINDS,
  AI_AGENT_LIMIT_DEFAULTS,
  AI_AGENT_POLICY_SNAPSHOT_VERSION,
  AI_AGENT_TRIGGER_KINDS,
  SUPPORTED_AGENT_MODES,
  allowedModesForKind,
  minAgentMode,
} from '../types/aiAgents';

describe('aiAgents validators', () => {
  it("AI_AGENT_TRIGGER_KINDS includes 'anomaly' (wave 6 PR 4, #3828)", () => {
    expect(AI_AGENT_TRIGGER_KINDS).toContain('anomaly');
  });

  it('fills limit defaults and clamps maxima', () => {
    expect(aiAgentLimitsSchema.parse({})).toEqual(AI_AGENT_LIMIT_DEFAULTS);
    expect(aiAgentLimitsSchema.safeParse({ maxDevicesPerRun: 51 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ wallClockSeconds: 1801 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxDevicesPerRun: 0 }).success).toBe(false);
  });

  it('maxActionsPerRun defaults to 3 and clamps to [1,10]', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxActionsPerRun).toBe(3);
    expect(aiAgentLimitsSchema.parse({}).maxActionsPerRun).toBe(3);
    expect(aiAgentLimitsSchema.safeParse({ maxActionsPerRun: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxActionsPerRun: 10 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxActionsPerRun: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxActionsPerRun: 11 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxActionsPerRun: 2.5 }).success).toBe(false);
  });

  it('maxPolicyDecisionsPerDay defaults to 10 and clamps to [1,200] (wave 5 Part A, #3827)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxPolicyDecisionsPerDay).toBe(10);
    expect(aiAgentLimitsSchema.parse({}).maxPolicyDecisionsPerDay).toBe(10);
    expect(aiAgentLimitsSchema.safeParse({ maxPolicyDecisionsPerDay: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxPolicyDecisionsPerDay: 200 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxPolicyDecisionsPerDay: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxPolicyDecisionsPerDay: 201 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxPolicyDecisionsPerDay: 2.5 }).success).toBe(false);
  });

  it('maxConsecutiveFailures defaults to 3 and clamps to [1,10], no 0-disables (wave 6 PR 2, #3828)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxConsecutiveFailures).toBe(3);
    expect(aiAgentLimitsSchema.parse({}).maxConsecutiveFailures).toBe(3);
    expect(aiAgentLimitsSchema.safeParse({ maxConsecutiveFailures: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxConsecutiveFailures: 10 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxConsecutiveFailures: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxConsecutiveFailures: 11 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxConsecutiveFailures: 2.5 }).success).toBe(false);
  });

  it('maxVerdictRunsPerHour/maxConcurrentVerdictRuns/verdictBudgetCentsPerRun default-fill on an empty parse (phase 2 P2-1)', () => {
    const parsed = aiAgentLimitsSchema.parse({});
    expect(parsed.maxVerdictRunsPerHour).toBe(200);
    expect(parsed.maxConcurrentVerdictRuns).toBe(4);
    expect(parsed.verdictBudgetCentsPerRun).toBe(5);
  });

  it('maxConcurrentSweepRuns/maxSweepRunsPerHour/sweepBudgetCentsPerRun/sweepMaxTurns default-fill and clamp (phase 2 P2-2)', () => {
    const parsed = aiAgentLimitsSchema.parse({});
    expect(parsed.maxConcurrentSweepRuns).toBe(2);
    expect(parsed.maxSweepRunsPerHour).toBe(20);
    expect(parsed.sweepBudgetCentsPerRun).toBe(30);
    expect(parsed.sweepMaxTurns).toBe(8);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentSweepRuns: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentSweepRuns: 11 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxSweepRunsPerHour: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxSweepRunsPerHour: 201 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ sweepBudgetCentsPerRun: 4 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ sweepBudgetCentsPerRun: 101 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ sweepMaxTurns: 2 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ sweepMaxTurns: 21 }).success).toBe(false);
  });

  it('maxConcurrentNarrativeRuns/maxNarrativeRunsPerHour/narrativeBudgetCentsPerRun/narrativeMaxTurns default-fill and clamp (phase 2 P2-3)', () => {
    const parsed = aiAgentLimitsSchema.parse({});
    expect(parsed.maxConcurrentNarrativeRuns).toBe(1);
    expect(parsed.maxNarrativeRunsPerHour).toBe(5);
    expect(parsed.narrativeBudgetCentsPerRun).toBe(20);
    expect(parsed.narrativeMaxTurns).toBe(3);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentNarrativeRuns: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentNarrativeRuns: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentNarrativeRuns: 5 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentNarrativeRuns: 6 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxNarrativeRunsPerHour: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxNarrativeRunsPerHour: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxNarrativeRunsPerHour: 50 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxNarrativeRunsPerHour: 51 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ narrativeBudgetCentsPerRun: 4 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ narrativeBudgetCentsPerRun: 5 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ narrativeBudgetCentsPerRun: 100 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ narrativeBudgetCentsPerRun: 101 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ narrativeMaxTurns: 1 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ narrativeMaxTurns: 2 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ narrativeMaxTurns: 8 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ narrativeMaxTurns: 9 }).success).toBe(false);
  });

  it('maxConcurrentTriageRuns/maxTriageRunsPerHour/triageBudgetCentsPerRun/triageMaxTurns default-fill and clamp (phase 2 P2-4)', () => {
    const parsed = aiAgentLimitsSchema.parse({});
    expect(parsed.maxConcurrentTriageRuns).toBe(2);
    expect(parsed.maxTriageRunsPerHour).toBe(30);
    expect(parsed.triageBudgetCentsPerRun).toBe(10);
    expect(parsed.triageMaxTurns).toBe(6);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentTriageRuns: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentTriageRuns: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentTriageRuns: 10 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxConcurrentTriageRuns: 11 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxTriageRunsPerHour: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxTriageRunsPerHour: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxTriageRunsPerHour: 200 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxTriageRunsPerHour: 201 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ triageBudgetCentsPerRun: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ triageBudgetCentsPerRun: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ triageBudgetCentsPerRun: 50 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ triageBudgetCentsPerRun: 51 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ triageMaxTurns: 1 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ triageMaxTurns: 2 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ triageMaxTurns: 12 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ triageMaxTurns: 13 }).success).toBe(false);
  });

  it('promoteThreshold default-fills and clamps (phase 2 P2-5)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.promoteThreshold).toBe(20);
    expect(aiAgentLimitsSchema.parse({}).promoteThreshold).toBe(20);
    expect(aiAgentLimitsSchema.safeParse({ promoteThreshold: 4 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ promoteThreshold: 5 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ promoteThreshold: 200 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ promoteThreshold: 201 }).success).toBe(false);
  });

  it('maxUnattendedDevicesPerSweep defaults to 3 and clamps to [1,50] (#4442 W05)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxUnattendedDevicesPerSweep).toBe(3);
    expect(aiAgentLimitsSchema.parse({}).maxUnattendedDevicesPerSweep).toBe(3);
    expect(aiAgentLimitsSchema.safeParse({ maxUnattendedDevicesPerSweep: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ maxUnattendedDevicesPerSweep: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxUnattendedDevicesPerSweep: 50 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ maxUnattendedDevicesPerSweep: 51 }).success).toBe(false);
  });

  it('sweepPromoteThreshold defaults to 10 and clamps to [1,200] (#4442 W05)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.sweepPromoteThreshold).toBe(10);
    expect(aiAgentLimitsSchema.parse({}).sweepPromoteThreshold).toBe(10);
    expect(aiAgentLimitsSchema.safeParse({ sweepPromoteThreshold: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ sweepPromoteThreshold: 1 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ sweepPromoteThreshold: 200 }).success).toBe(true);
    expect(aiAgentLimitsSchema.safeParse({ sweepPromoteThreshold: 201 }).success).toBe(false);
  });

  it('AI_AGENT_POLICY_SNAPSHOT_VERSION is 13 (sweep act-limits bump, #4442 W05)', () => {
    expect(AI_AGENT_POLICY_SNAPSHOT_VERSION).toBe(18);
  });

  it('rejects instructions over 2000 chars and unknown allowlist shapes', () => {
    expect(aiAgentPolicyFieldsSchema.safeParse({ instructions: 'x'.repeat(2001) }).success).toBe(false);
    expect(aiAgentPolicyFieldsSchema.safeParse({ toolAllowlist: ['run_script', 'manage_services:restart'] }).success).toBe(true);
    expect(aiAgentPolicyFieldsSchema.safeParse({ toolAllowlist: ['bad tool name!'] }).success).toBe(false);
  });

  // #13113 / #13236 W1: the bounds are payload limits, not policy. The picker
  // stops at the same count, and agentToolGrants.contract.test.ts (API) keeps
  // the count above every entry the picker can select.
  it('the toolAllowlist bounds are 1,024 entries, 128 characters per entry, and 100 picker flow entries', () => {
    expect(AI_AGENT_TOOL_ALLOWLIST_MAX).toBe(1024);
    expect(AI_AGENT_TOOL_REF_MAX_LENGTH).toBe(128);
    expect(AGENT_PICKER_FLOW_ENTRIES_MAX).toBe(100);
  });

  const create = { kind: 'triage', name: 'Triage', ownerScope: 'partner' };
  const toolAllowlistSchemas: Array<[string, (toolAllowlist: string[]) => ReturnType<typeof updateAiAgentSchema.safeParse>]> = [
    ['aiAgentPolicyFieldsSchema', (toolAllowlist) => aiAgentPolicyFieldsSchema.safeParse({ toolAllowlist })],
    ['createAiAgentSchema', (toolAllowlist) => createAiAgentSchema.safeParse({ ...create, toolAllowlist })],
    ['updateAiAgentSchema', (toolAllowlist) => updateAiAgentSchema.safeParse({ toolAllowlist })],
    ['previewAiAgentSchema', (toolAllowlist) => previewAiAgentSchema.safeParse({ kind: 'triage', ownerScope: 'partner', toolAllowlist })],
  ];

  it.each(toolAllowlistSchemas)('%s accepts exactly AI_AGENT_TOOL_ALLOWLIST_MAX entries and refuses one more at the array path', (_name, parse) => {
    const full = Array.from({ length: AI_AGENT_TOOL_ALLOWLIST_MAX }, (_, i) => `tool_${i}`);
    const accepted = parse(full);
    expect(accepted.success).toBe(true);
    expect((accepted.data as { toolAllowlist?: string[] }).toolAllowlist).toEqual(full);
    const refused = parse([...full, 'tool_extra']);
    expect(refused.success).toBe(false);
    // The web maps this refusal by its field path (the array itself, not an
    // entry such as `toolAllowlist.3`), so pin that the cap is reported there.
    expect(refused.error?.issues.map((i) => i.path)).toEqual([['toolAllowlist']]);
  });

  it.each(toolAllowlistSchemas)('%s accepts a 128-character entry and refuses a 129-character one at the entry path', (_name, parse) => {
    const atLimit = `a${'b'.repeat(127)}`;
    const overLimit = `${atLimit}c`;
    expect(atLimit).toHaveLength(128);
    expect(parse(['run_script', atLimit]).success).toBe(true);
    const refused = parse(['run_script', overLimit]);
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((i) => i.path)).toEqual([['toolAllowlist', 1]]);
  });

  it('create requires kind + name; update forbids ownerScope/kind/orgId', () => {
    expect(createAiAgentSchema.safeParse({ name: 'Triage' }).success).toBe(false);
    expect(createAiAgentSchema.safeParse({ kind: 'triage', name: 'Triage', ownerScope: 'partner' }).success).toBe(true);
    const parsed = updateAiAgentSchema.parse({ ownerScope: 'partner', kind: 'patch', orgId: 'x', name: 'New' });
    expect(parsed).toEqual({ name: 'New' });
  });

  it('policy create / update accept an offering id or null (AI model registry W05)', () => {
    const id = '0b8f1f2e-6a1c-4c55-9a39-6a7f1e1c0a01';
    expect(updateAiAgentSchema.parse({ offeringId: id }).offeringId).toBe(id);
    expect(updateAiAgentSchema.parse({ offeringId: null }).offeringId).toBeNull();
    expect(updateAiAgentSchema.safeParse({ offeringId: 'opus' }).success).toBe(false);
    expect(createAiAgentSchema.parse({ kind: 'triage', name: 'T', offeringId: id }).offeringId).toBe(id);
    expect(createAiAgentSchema.safeParse({ kind: 'triage', name: 'T', offeringId: 'opus' }).success).toBe(false);
    // Absent stays absent on create: no default — an omitted offeringId means
    // the write does not choose by offering.
    expect(createAiAgentSchema.parse({ kind: 'triage', name: 'T' })).not.toHaveProperty('offeringId');
    expect(updateAiAgentSchema.parse({})).not.toHaveProperty('offeringId');
  });

  it('a PATCH never invents a value the caller did not send — at any depth', () => {
    // Regression: per-field .default() on the nested schemas meant a PATCH of
    // one guardrail path came back with services/registryKeys reset to [],
    // silently erasing an act-mode agent's protections. Same shape of bug reset
    // limits siblings and dropped triggers scoping (widening blast radius).
    expect(updateAiAgentSchema.parse({ protectedResources: { paths: ['/etc'] } })).toEqual({
      protectedResources: { paths: ['/etc'] },
    });
    expect(updateAiAgentSchema.parse({ limits: { maxDevicesPerRun: 5 } })).toEqual({
      limits: { maxDevicesPerRun: 5 },
    });
    expect(updateAiAgentSchema.parse({ triggers: { alertSeverities: ['low'] } })).toEqual({
      triggers: { alertSeverities: ['low'] },
    });
    expect(updateAiAgentSchema.parse({})).toEqual({});
    // ...while still validating the keys it IS given.
    expect(updateAiAgentSchema.safeParse({ limits: { maxDevicesPerRun: 51 } }).success).toBe(false);
  });

  it('create still materializes complete nested objects', () => {
    const created = createAiAgentSchema.parse({ kind: 'triage', name: 'Triage' });
    expect(created.limits).toEqual(AI_AGENT_LIMIT_DEFAULTS);
    expect(created.protectedResources).toEqual({ services: [], paths: [], registryKeys: [], deviceTags: [] });
    expect(created.recipients).toEqual({ userIds: [], roleIds: [] });
    expect(created.triggers.alertSeverities).toEqual(['critical', 'high']);
  });

  it('recipients target roles by id, and narrowing lists reject the empty array', () => {
    expect(aiAgentPolicyFieldsSchema.safeParse({ recipients: { roleIds: ['not-a-uuid'] } }).success).toBe(false);
    // [] would read as "matches nothing" — the opposite of "unrestricted".
    expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { siteIds: [] } }).success).toBe(false);
  });

  describe('triggers.ticketCategories / triggers.ticketPriorities (wave 6 PR 3, #3828)', () => {
    it('are absent (unrestricted) by default — no default value is invented', () => {
      const created = createAiAgentSchema.parse({ kind: 'helpdesk', name: 'Helpdesk' });
      expect(created.triggers.ticketCategories).toBeUndefined();
      expect(created.triggers.ticketPriorities).toBeUndefined();
    });

    it('accepts a narrowing list of categories/priorities', () => {
      const parsed = aiAgentPolicyFieldsSchema.parse({
        triggers: { ticketCategories: ['hardware', 'network'], ticketPriorities: ['high', 'urgent'] },
      });
      expect(parsed.triggers.ticketCategories).toEqual(['hardware', 'network']);
      expect(parsed.triggers.ticketPriorities).toEqual(['high', 'urgent']);
    });

    it('rejects the empty array for both — [] would read as "matches nothing"', () => {
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { ticketCategories: [] } }).success).toBe(false);
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { ticketPriorities: [] } }).success).toBe(false);
    });

    it('rejects a priority value outside the ticket_priority enum', () => {
      const result = aiAgentPolicyFieldsSchema.safeParse({ triggers: { ticketPriorities: ['critical'] } });
      expect(result.success).toBe(false);
    });
  });

  describe('triggers.alertCategories (AI patch agent W04, #5750)', () => {
    it('is absent (unrestricted) by default — never an empty allowlist', () => {
      const created = createAiAgentSchema.parse({ kind: 'patch', name: 'Patch' });
      expect(created.triggers.alertCategories).toBeUndefined();
    });

    it('accepts a narrowing list of alert template categories', () => {
      const parsed = aiAgentPolicyFieldsSchema.parse({ triggers: { alertCategories: ['patching'] } });
      expect(parsed.triggers.alertCategories).toEqual(['patching']);
    });

    it('rejects the empty array — [] would read as "matches nothing"', () => {
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { alertCategories: [] } }).success).toBe(false);
    });

    it('an UPDATE may send null to clear the filter back to unrestricted; create may not', () => {
      // The PATCH merge is shallow ({ ...stored, ...input }), so an absent key
      // keeps the stored list. `null` is the one representable "clear" —
      // agentService drops the key when it sees it.
      expect(updateAiAgentSchema.parse({ triggers: { alertCategories: null } })).toEqual({ triggers: { alertCategories: null } });
      expect(createAiAgentSchema.safeParse({ kind: 'patch', name: 'Patch', triggers: { alertCategories: null } }).success).toBe(false);
    });
  });

  describe('triggers.anomalyTypes / metricNames / minAnomalyScore (wave 6 PR 4, #3828)', () => {
    it('are absent (unrestricted) by default — no default value is invented', () => {
      const created = createAiAgentSchema.parse({ kind: 'triage', name: 'Triage' });
      expect(created.triggers.anomalyTypes).toBeUndefined();
      expect(created.triggers.metricNames).toBeUndefined();
      expect(created.triggers.minAnomalyScore).toBeUndefined();
    });

    it('accepts a narrowing list of anomaly types/metric names and a score floor', () => {
      const parsed = aiAgentPolicyFieldsSchema.parse({
        triggers: { anomalyTypes: ['spike', 'drop'], metricNames: ['cpu_percent'], minAnomalyScore: 2.5 },
      });
      expect(parsed.triggers.anomalyTypes).toEqual(['spike', 'drop']);
      expect(parsed.triggers.metricNames).toEqual(['cpu_percent']);
      expect(parsed.triggers.minAnomalyScore).toBe(2.5);
    });

    it('rejects the empty array for anomalyTypes/metricNames — [] would read as "matches nothing"', () => {
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { anomalyTypes: [] } }).success).toBe(false);
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { metricNames: [] } }).success).toBe(false);
    });

    it('rejects a negative minAnomalyScore (unbounded-above, floor-only domain)', () => {
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { minAnomalyScore: -1 } }).success).toBe(false);
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { minAnomalyScore: 0 } }).success).toBe(true);
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { minAnomalyScore: 999 } }).success).toBe(true);
    });

    it('accepts free-text anomaly types beyond the current spike/drop/trend set — not a fixed enum', () => {
      const result = aiAgentPolicyFieldsSchema.safeParse({ triggers: { anomalyTypes: ['future_type'] } });
      expect(result.success).toBe(true);
    });
  });

  describe('triggers.anomalyEnabled — conservative per-agent opt-in (wave 6 PR 4 follow-up, #3828)', () => {
    it('defaults to false — NOT the "absent = unrestricted" convention every other narrowing filter uses', () => {
      const created = createAiAgentSchema.parse({ kind: 'triage', name: 'Triage' });
      expect(created.triggers.anomalyEnabled).toBe(false);
    });

    it('a patch omitting anomalyEnabled leaves it unset (no invented default on the patch variant)', () => {
      const parsed = aiAgentTriggersPatchSchema.parse({});
      expect(parsed.anomalyEnabled).toBeUndefined();
    });

    it('accepts an explicit true/false', () => {
      expect(aiAgentPolicyFieldsSchema.parse({ triggers: { anomalyEnabled: true } }).triggers.anomalyEnabled)
        .toBe(true);
      expect(aiAgentPolicyFieldsSchema.parse({ triggers: { anomalyEnabled: false } }).triggers.anomalyEnabled)
        .toBe(false);
    });

    it('rejects a non-boolean value', () => {
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { anomalyEnabled: 'true' } }).success).toBe(false);
    });
  });

  describe('triggers.ticketWorkRuns — ticket work-run stage gate (W03 #4176)', () => {
    it('defaults to false on create, accepts a boolean, refuses a string', () => {
      const created = createAiAgentSchema.parse({ kind: 'helpdesk', name: 'Helpdesk' });
      expect(created.triggers.ticketWorkRuns).toBe(false);
      expect(aiAgentPolicyFieldsSchema.parse({ triggers: { ticketWorkRuns: true } }).triggers.ticketWorkRuns).toBe(true);
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { ticketWorkRuns: 'true' } }).success).toBe(false);
    });
  });

  describe('triggers.ticketReplyMode — draft | review, org-row-only (W07 #4176, W00 C7)', () => {
    it('defaults to draft on create, accepts draft and review, rejects auto', () => {
      const created = createAiAgentSchema.parse({ kind: 'helpdesk', name: 'Helpdesk' });
      expect(created.triggers.ticketReplyMode).toBe('draft');
      expect(aiAgentTriggersSchema.parse({}).ticketReplyMode).toBe('draft');
      expect(aiAgentTriggersPatchSchema.safeParse({ ticketReplyMode: 'review' }).success).toBe(true);
      expect(aiAgentTriggersPatchSchema.safeParse({ ticketReplyMode: 'auto' }).success).toBe(false);
      expect(aiAgentTriggersPatchSchema.parse({}).ticketReplyMode).toBeUndefined();
    });
  });

  describe('triggers.ticketAutonomousWrites — conservative per-agent opt-in (phase 2 P2-4, #4191)', () => {
    it('defaults to false — NOT the "absent = unrestricted" convention every other narrowing filter uses', () => {
      const created = createAiAgentSchema.parse({ kind: 'helpdesk', name: 'Helpdesk' });
      expect(created.triggers.ticketAutonomousWrites).toBe(false);
    });

    it('a patch omitting ticketAutonomousWrites leaves it unset (no invented default on the patch variant)', () => {
      const parsed = aiAgentTriggersPatchSchema.parse({});
      expect(parsed.ticketAutonomousWrites).toBeUndefined();
    });

    it('accepts an explicit true/false', () => {
      expect(aiAgentPolicyFieldsSchema.parse({ triggers: { ticketAutonomousWrites: true } })
        .triggers.ticketAutonomousWrites).toBe(true);
      expect(aiAgentPolicyFieldsSchema.parse({ triggers: { ticketAutonomousWrites: false } })
        .triggers.ticketAutonomousWrites).toBe(false);
    });

    it('rejects a non-boolean value', () => {
      expect(aiAgentPolicyFieldsSchema.safeParse({ triggers: { ticketAutonomousWrites: 'true' } }).success)
        .toBe(false);
    });
  });

  it('minAgentMode picks the stricter mode', () => {
    expect(minAgentMode('act', 'shadow')).toBe('shadow');
    expect(minAgentMode('off', 'act')).toBe('off');
    expect(minAgentMode('act', 'act')).toBe('act');
  });

  it("SUPPORTED_AGENT_MODES admits 'act' (Task 6, #3826)", () => {
    expect([...SUPPORTED_AGENT_MODES].sort()).toEqual(['act', 'off', 'shadow']);
  });

  describe('actAssets — per-script act authorization', () => {
    it('defaults to an empty scriptIds and supervisedActionKeys list', () => {
      expect(aiAgentActAssetsSchema.parse({})).toEqual({ scriptIds: [], supervisedActionKeys: [] });
      expect(aiAgentPolicyFieldsSchema.parse({}).actAssets).toEqual({
        scriptIds: [],
        supervisedActionKeys: [],
      });
    });

    it('accepts up to 50 uuid scriptIds and rejects non-uuid entries', () => {
      const uuid = '11111111-1111-4111-8111-111111111111';
      expect(aiAgentActAssetsSchema.safeParse({ scriptIds: [uuid] }).success).toBe(true);
      expect(aiAgentActAssetsSchema.safeParse({ scriptIds: ['not-a-uuid'] }).success).toBe(false);
      expect(aiAgentActAssetsSchema.safeParse({ scriptIds: Array(51).fill(uuid) }).success).toBe(false);
    });

    it('dedupes a scriptId listed twice, on create and on PATCH (#5089 review)', () => {
      const uuid = '11111111-1111-4111-8111-111111111111';
      expect(aiAgentActAssetsSchema.parse({ scriptIds: [uuid, uuid] }).scriptIds).toEqual([uuid]);
      expect(updateAiAgentSchema.parse({ actAssets: { scriptIds: [uuid, uuid] } })).toEqual({
        actAssets: { scriptIds: [uuid] },
      });
    });

    it('a PATCH of actAssets does not invent siblings and update forbids nothing else', () => {
      const uuid = '22222222-2222-4222-8222-222222222222';
      expect(updateAiAgentSchema.parse({ actAssets: { scriptIds: [uuid] } })).toEqual({
        actAssets: { scriptIds: [uuid] },
      });
    });

    it('create materializes actAssets with the empty default', () => {
      const created = createAiAgentSchema.parse({ kind: 'triage', name: 'Triage' });
      expect(created.actAssets).toEqual({ scriptIds: [], supervisedActionKeys: [] });
    });
  });

  describe('actAssets.supervisedActionKeys — wave 5 Part B (#3827) shape only', () => {
    it('accepts a bare-tool or tool:action key (TOOL_REF format) and rejects a malformed one', () => {
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: ['manage_services:restart'] }).success)
        .toBe(true);
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: ['security_scan'] }).success).toBe(true);
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: ['Not Valid!'] }).success).toBe(false);
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: ['a:b:c'] }).success).toBe(false);
    });

    it('caps at 50 entries', () => {
      const keys = Array(50).fill('manage_services:restart');
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: keys }).success).toBe(true);
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: [...keys, 'security_scan:remove'] }).success)
        .toBe(false);
    });

    it('a PATCH of only supervisedActionKeys does not invent scriptIds', () => {
      expect(updateAiAgentSchema.parse({ actAssets: { supervisedActionKeys: ['security_scan:quarantine'] } }))
        .toEqual({ actAssets: { supervisedActionKeys: ['security_scan:quarantine'] } });
    });

    it('does NOT perform registry/four_eyes/secret semantic rejection — that is API-only (agentService.ts)', () => {
      // Shared has no access to POLICY_DECIDABLE_TIER3 / aiGuardrails.ts, so an
      // unregistered-but-TOOL_REF-shaped key passes shape validation here; the
      // write-time 422 comes from validateAuthorizationKeys in the API layer.
      expect(aiAgentActAssetsSchema.safeParse({ supervisedActionKeys: ['not_a_real_tool:whatever'] }).success)
        .toBe(true);
    });
  });
});

describe('alertVerdictOutcomeSchema', () => {
  it('accepts a minimal verdict and caps rationale at 400 chars', () => {
    expect(alertVerdictOutcomeSchema.safeParse({
      classification: 'transient_self_healed', confidence: 0.9, rationale: 'cleared in 40s',
    }).success).toBe(true);
    expect(alertVerdictOutcomeSchema.safeParse({
      classification: 'actionable', confidence: 0.5, rationale: 'x'.repeat(401),
    }).success).toBe(false);
  });
  it('rejects unknown classifications, out-of-range confidence, and suggestions for other tools', () => {
    expect(alertVerdictOutcomeSchema.safeParse({ classification: 'bogus', confidence: 0.5, rationale: 'r' }).success).toBe(false);
    expect(alertVerdictOutcomeSchema.safeParse({ classification: 'actionable', confidence: 1.5, rationale: 'r' }).success).toBe(false);
    expect(alertVerdictOutcomeSchema.safeParse({
      classification: 'actionable', confidence: 0.5, rationale: 'r',
      suggestedAction: { tool: 'run_script', action: 'run', alertId: '0f2e2c7e-0c7d-4f7e-9c1c-1f4f2c1a9b10' },
    }).success).toBe(false);
  });
  // Review round 2 (IMPORTANT 2): bounds tightened to 1..720 — a
  // MODEL-suggested suppression may never be indefinite (`0` = forever is a
  // human-only choice on the real `manage_alerts` tool schema,
  // aiToolSchemas.ts, which stays `min(0)` deliberately). Keep this bound in
  // sync with `outcomeTools.ts`'s `SUBMIT_ALERT_VERDICT_SHAPE`.
  it('bounds suppressDuration to 1..720 hours (0 rejects — no indefinite suppression from a model)', () => {
    const base = { classification: 'recurring_pattern', confidence: 0.8, rationale: 'nightly' };
    const id = '0f2e2c7e-0c7d-4f7e-9c1c-1f4f2c1a9b10';
    expect(alertVerdictOutcomeSchema.safeParse({ ...base, suggestedAction: { tool: 'manage_alerts', action: 'suppress', alertId: id, suppressDuration: 1 } }).success).toBe(true);
    expect(alertVerdictOutcomeSchema.safeParse({ ...base, suggestedAction: { tool: 'manage_alerts', action: 'suppress', alertId: id, suppressDuration: 24 } }).success).toBe(true);
    expect(alertVerdictOutcomeSchema.safeParse({ ...base, suggestedAction: { tool: 'manage_alerts', action: 'suppress', alertId: id, suppressDuration: 0 } }).success).toBe(false);
    expect(alertVerdictOutcomeSchema.safeParse({ ...base, suggestedAction: { tool: 'manage_alerts', action: 'suppress', alertId: id, suppressDuration: 721 } }).success).toBe(false);
  });
});

describe('limits v5', () => {
  it('has verdict defaults and bounds', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxVerdictRunsPerHour).toBe(200);
    expect(AI_AGENT_LIMIT_DEFAULTS.maxConcurrentVerdictRuns).toBe(4);
    expect(AI_AGENT_LIMIT_DEFAULTS.verdictBudgetCentsPerRun).toBe(5);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxVerdictRunsPerHour: 2001 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxConcurrentVerdictRuns: 0 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, verdictBudgetCentsPerRun: 51 }).success).toBe(false);
  });
});

describe('limits v6', () => {
  it('has sweep-profile defaults and bounds (phase 2 P2-2)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxConcurrentSweepRuns).toBe(2);
    expect(AI_AGENT_LIMIT_DEFAULTS.maxSweepRunsPerHour).toBe(20);
    expect(AI_AGENT_LIMIT_DEFAULTS.sweepBudgetCentsPerRun).toBe(30);
    expect(AI_AGENT_LIMIT_DEFAULTS.sweepMaxTurns).toBe(8);
    expect(AI_AGENT_POLICY_SNAPSHOT_VERSION).toBe(18);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxConcurrentSweepRuns: 11 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxSweepRunsPerHour: 201 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, sweepBudgetCentsPerRun: 4 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, sweepMaxTurns: 2 }).success).toBe(false);
  });
});

describe('limits v7', () => {
  it('has narrative-profile defaults and bounds (phase 2 P2-3)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxConcurrentNarrativeRuns).toBe(1);
    expect(AI_AGENT_LIMIT_DEFAULTS.maxNarrativeRunsPerHour).toBe(5);
    expect(AI_AGENT_LIMIT_DEFAULTS.narrativeBudgetCentsPerRun).toBe(20);
    expect(AI_AGENT_LIMIT_DEFAULTS.narrativeMaxTurns).toBe(3);
    expect(AI_AGENT_POLICY_SNAPSHOT_VERSION).toBe(18);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxConcurrentNarrativeRuns: 6 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxNarrativeRunsPerHour: 51 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, narrativeBudgetCentsPerRun: 4 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, narrativeMaxTurns: 9 }).success).toBe(false);
    // The v7 default object must itself round-trip through the schema — a
    // default outside its own bound is the classic way a limits bump ships
    // broken (the parse below fails if any of the four is out of range).
    expect(aiAgentLimitsSchema.parse({ ...AI_AGENT_LIMIT_DEFAULTS })).toEqual(AI_AGENT_LIMIT_DEFAULTS);
  });
});

describe('limits v8', () => {
  it('has triage-profile defaults and bounds (phase 2 P2-4, #4191)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.maxConcurrentTriageRuns).toBe(2);
    expect(AI_AGENT_LIMIT_DEFAULTS.maxTriageRunsPerHour).toBe(30);
    expect(AI_AGENT_LIMIT_DEFAULTS.triageBudgetCentsPerRun).toBe(10);
    expect(AI_AGENT_LIMIT_DEFAULTS.triageMaxTurns).toBe(6);
    expect(AI_AGENT_POLICY_SNAPSHOT_VERSION).toBe(18);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxConcurrentTriageRuns: 11 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxTriageRunsPerHour: 201 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, triageBudgetCentsPerRun: 51 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, triageMaxTurns: 13 }).success).toBe(false);
    // The v8 default object must itself round-trip through the schema — a
    // default outside its own bound is the classic way a limits bump ships
    // broken (the parse below fails if any of the four is out of range).
    expect(aiAgentLimitsSchema.parse({ ...AI_AGENT_LIMIT_DEFAULTS })).toEqual(AI_AGENT_LIMIT_DEFAULTS);
  });
});

describe('troubleshoot kind (Wisp delegation W1, #11084)', () => {
  it('is a kind whose modes exclude act: its proposals must never become policy-decidable', () => {
    expect(AI_AGENT_KINDS).toContain('troubleshoot');
    expect(allowedModesForKind('troubleshoot')).toEqual(['off', 'shadow']);
  });
  it('is never user-creatable at either owner scope (system-provisioned only)', () => {
    for (const ownerScope of ['partner', 'organization', undefined]) {
      for (const mode of ['off', 'shadow']) {
        const parsed = createAiAgentSchema.safeParse({ name: 'T', kind: 'troubleshoot', mode, ...(ownerScope ? { ownerScope } : {}) });
        expect(parsed.success).toBe(false);
      }
    }
  });
});

describe('designer kind', () => {
  it('is a create-able kind whose modes exclude shadow', () => {
    expect(AI_AGENT_KINDS).toContain('designer');
    expect(allowedModesForKind('designer')).toEqual(['off', 'act']);
    expect(allowedModesForKind('triage')).toEqual(['off', 'shadow', 'act']);
    const base = { name: 'Designer', kind: 'designer', ownerScope: 'partner' };
    expect(createAiAgentSchema.safeParse({ ...base, mode: 'shadow' }).success).toBe(false);
    expect(createAiAgentSchema.safeParse({ ...base, mode: 'act' }).success).toBe(true);
  });
  it('bounds the design limits', () => {
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, maxDesignRunsPerDay: 25 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, designBudgetCentsPerRun: 24 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse(AI_AGENT_LIMIT_DEFAULTS).success).toBe(true);
    expect(AI_AGENT_POLICY_SNAPSHOT_VERSION).toBe(18);
  });
  it('#5870: bounds designWallClockSeconds like analysisWallClockSeconds (60s-1800s)', () => {
    expect(AI_AGENT_LIMIT_DEFAULTS.designWallClockSeconds).toBe(1800);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, designWallClockSeconds: 59 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, designWallClockSeconds: 1801 }).success).toBe(false);
    expect(aiAgentLimitsSchema.safeParse({ ...AI_AGENT_LIMIT_DEFAULTS, designWallClockSeconds: 1800 }).success).toBe(true);
  });
});

describe('analysis limits bounds (execution plane W04, spec §5.4)', () => {
  it.each([
    ['analysisMaxChainDepth', 0], ['analysisMaxChainDepth', 21],
    ['analysisMaxChainRuns', 0], ['analysisMaxChainRuns', 41],
    ['analysisMaxChainBudgetCents', 49], ['analysisMaxChainBudgetCents', 5001],
  ] as const)('rejects %s = %d', (field, value) => {
    expect(aiAgentLimitsPatchSchema.safeParse({ [field]: value }).success).toBe(false);
  });
  it('fills the chain bounds from defaults when a stored limits object lacks them', () => {
    expect(aiAgentLimitsSchema.parse({})).toMatchObject({ analysisMaxChainDepth: 8, analysisMaxChainRuns: 12, analysisMaxChainBudgetCents: 600 });
  });
  it.each([[49, false], [50, true], [1000, true], [5000, true], [5001, false], [1.5, false]] as const)(
    'analysisMaxFrameDevices %s → %s', (value, ok) => {
      expect(aiAgentLimitsPatchSchema.safeParse({ analysisMaxFrameDevices: value }).success).toBe(ok);
    });
  it('a stored policy without analysisMaxFrameDevices parses to the default', () => {
    const { analysisMaxFrameDevices: _omit, ...rest } = AI_AGENT_LIMIT_DEFAULTS;
    expect(aiAgentLimitsSchema.parse(rest).analysisMaxFrameDevices).toBe(1000);
  });

  it('accepts the defaults', () => {
    expect(aiAgentLimitsPatchSchema.safeParse(AI_AGENT_LIMIT_DEFAULTS).success).toBe(true);
  });

  it.each([
    ['analysisMaxInputDevicesPerRun', 201],
    ['analysisMaxTurnsPerRun', 81],
    ['analysisWallClockSeconds', 1801],
    ['analysisMaxComputeSeconds', 3601],
    ['analysisMaxComputeCentsPerRun', 201],
    ['analysisMaxStagedBytesPerRun', 1024 * 1024 * 1024 + 1],
    ['analysisMaxArtifactBytesPerRun', 512 * 1024 * 1024 + 1],
    ['analysisMaxBudgetCentsPerRun', 501],
    ['analysisMaxRunsPerHour', 101],
    ['analysisMaxConcurrentRuns', 6],
    ['analysisMaxStepTimeoutSeconds', 601],
    ['analysisMaxStepsPerRun', 101],
  ] as const)('rejects %s above its bound', (field, value) => {
    expect(aiAgentLimitsPatchSchema.safeParse({ [field]: value }).success).toBe(false);
  });
});

describe('AI Operator task-wide budget bounds (v15, recipe library E2)', () => {
  it('accepts the defaults', () => {
    expect(aiAgentLimitsPatchSchema.safeParse(AI_AGENT_LIMIT_DEFAULTS).success).toBe(true);
  });

  it.each([
    ['taskMaxReasoningRuns', 0],
    ['taskMaxReasoningRuns', 21],
    ['taskMaxMutationAttemptsPerTarget', 0],
    ['taskMaxMutationAttemptsPerTarget', 11],
    ['taskMaxBudgetCents', 0],
    ['taskMaxBudgetCents', 100001],
    ['taskDeadlineHours', 0],
    ['taskDeadlineHours', 721],
    ['taskMaxActiveTargets', 0],
    ['taskMaxActiveTargets', 101],
    ['taskMaxPendingPerOrg', 0],
    ['taskMaxPendingPerOrg', 1001],
  ] as const)('rejects %s = %s', (field, value) => {
    expect(aiAgentLimitsPatchSchema.safeParse({ [field]: value }).success).toBe(false);
  });

  it.each([
    ['taskMaxReasoningRuns', 20],
    ['taskMaxMutationAttemptsPerTarget', 10],
    ['taskMaxBudgetCents', 100000],
    ['taskDeadlineHours', 720],
    ['taskMaxActiveTargets', 100],
    ['taskMaxPendingPerOrg', 1000],
  ] as const)('accepts %s at its ceiling (%s)', (field, value) => {
    expect(aiAgentLimitsPatchSchema.safeParse({ [field]: value }).success).toBe(true);
  });
});

describe('analysisOutcomeSchema (execution plane W04)', () => {
  const handle = () => '11111111-1111-4111-8111-111111111111';

  it('accepts a minimal outcome and rejects oversize collections', () => {
    expect(analysisOutcomeSchema.safeParse({
      summary: 'ok', findings: [], artifactHandles: [], proposedActions: [],
    }).success).toBe(true);
    expect(analysisOutcomeSchema.safeParse({
      summary: 'x'.repeat(4001), findings: [], artifactHandles: [], proposedActions: [],
    }).success).toBe(false);
    expect(analysisOutcomeSchema.safeParse({
      summary: 'ok',
      findings: [],
      artifactHandles: Array.from({ length: 101 }, handle),
      proposedActions: [],
    }).success).toBe(false);
  });

  it('rejects unknown keys on a proposed action (strict)', () => {
    expect(analysisOutcomeSchema.safeParse({
      summary: 'ok',
      findings: [],
      artifactHandles: [],
      proposedActions: [{ tool: 'manage_services', args: {}, rationale: 'r', execute: true }],
    }).success).toBe(false);
  });

  it('accepts a full outcome with findings and proposals', () => {
    expect(analysisOutcomeSchema.safeParse({
      summary: 'ok',
      findings: [{ title: 't', severity: 'high', detail: 'd', artifactHandles: [handle()] }],
      artifactHandles: [handle()],
      proposedActions: [{
        tool: 'manage_services',
        action: 'restart',
        deviceId: '22222222-2222-4222-8222-222222222222',
        args: { name: 'spooler' },
        rationale: 'stopped since boot',
      }],
    }).success).toBe(true);
  });

  it('rejects a non-uuid artifact handle', () => {
    expect(analysisOutcomeSchema.safeParse({
      summary: 'ok', findings: [], artifactHandles: ['../../etc/passwd'], proposedActions: [],
    }).success).toBe(false);
  });
});

describe('agent policy model string is retired (W08, #7606)', () => {
  it.each([
    ['create', () => createAiAgentSchema.safeParse({ kind: 'triage', name: 'T', model: 'claude-x' })],
    ['create (null)', () => createAiAgentSchema.safeParse({ kind: 'triage', name: 'T', model: null })],
    ['update', () => updateAiAgentSchema.safeParse({ model: 'claude-x' })],
    ['update (null)', () => updateAiAgentSchema.safeParse({ model: null })],
    ['preview', () => previewAiAgentSchema.safeParse({ kind: 'triage', model: 'claude-x' })],
  ])('%s with model → rejected naming offeringId', (_n, parse) => {
    const r = parse();
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.message)).toContain(retiredAiModelFieldMessage('model'));
    expect(JSON.stringify(r.error!.issues)).toContain('offeringId');
  });

  it('create / update without model still parse and have no model key', () => {
    expect(createAiAgentSchema.parse({ kind: 'triage', name: 'T' })).not.toHaveProperty('model');
    expect(updateAiAgentSchema.parse({ name: 'x' })).not.toHaveProperty('model');
  });
});

describe('actAssets Wisp restart fields (W03b, C6)', () => {
  it('accepts a literal service list of 1 to 20 entries; a supplied list may not be empty (C6)', () => {
    expect(aiAgentActAssetsPatchSchema.parse({ wispActAllowed: true, wispRestartServiceNames: ['nginx', 'Spooler'] }))
      .toEqual({ wispActAllowed: true, wispRestartServiceNames: ['nginx', 'Spooler'] });
    expect(aiAgentActAssetsPatchSchema.parse({ wispRestartServiceNames: ['nginx'] }).wispRestartServiceNames).toEqual(['nginx']);
    expect(aiAgentActAssetsPatchSchema.safeParse({ wispRestartServiceNames: [] }).success).toBe(false);
  });

  it('rejects an entry carrying a Unicode control or format character', () => {
    for (const name of ['nginx\u0085', 'a\u009bb', 'Spooler\u200b', 'a\u202eb', '\ufeffnginx']) {
      expect(wispLiteralServiceNameSchema.safeParse(name).success).toBe(false);
      expect(aiAgentActAssetsPatchSchema.safeParse({ wispRestartServiceNames: [name] }).success).toBe(false);
    }
  });

  it('rejects wildcards, 21 entries and the agent own name', () => {
    expect(aiAgentActAssetsPatchSchema.safeParse({ wispRestartServiceNames: ['*'] }).success).toBe(false);
    expect(aiAgentActAssetsPatchSchema.safeParse({
      wispRestartServiceNames: Array.from({ length: 21 }, (_, i) => `svc${i}`),
    }).success).toBe(false);
    expect(aiAgentActAssetsPatchSchema.safeParse({
      wispRestartServiceNames: Array.from({ length: 20 }, (_, i) => `svc${i}`),
    }).success).toBe(true);
    expect(aiAgentActAssetsPatchSchema.safeParse({ wispRestartServiceNames: ['BreezeAgent'] }).success).toBe(false);
    expect(wispLiteralServiceNameSchema.safeParse('breeze-agent.service').success).toBe(false);
  });

  it('a partial patch with only wispActAllowed is accepted and nothing is defaulted in', () => {
    expect(aiAgentActAssetsPatchSchema.parse({ wispActAllowed: false })).toEqual({ wispActAllowed: false });
    const full = aiAgentActAssetsSchema.parse({});
    expect(full).toEqual({ scriptIds: [], supervisedActionKeys: [] });
    expect('wispActAllowed' in full).toBe(false);
    expect('wispRestartServiceNames' in full).toBe(false);
  });
});

describe('toolCapabilitiesChosen (agent tool grants W2, #13236)', () => {
  const base = { kind: 'triage' as const, name: 'Triage' };
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => `cap_${String.fromCharCode(97 + (i % 26))}${'x'.repeat(Math.floor(i / 26))}`);

  it('create without the field defaults to []', () => {
    expect(createAiAgentSchema.parse(base).toolCapabilitiesChosen).toEqual([]);
  });

  it('update without the field leaves it undefined (absent key)', () => {
    const parsed = updateAiAgentSchema.parse({ name: 'x' });
    expect(parsed.toolCapabilitiesChosen).toBeUndefined();
    expect('toolCapabilitiesChosen' in parsed).toBe(false);
  });

  it('accepts capability-shaped ids on create, update and preview', () => {
    expect(
      createAiAgentSchema.parse({ ...base, toolCapabilitiesChosen: ['tickets', 'alerts_monitoring'] }).toolCapabilitiesChosen,
    ).toEqual(['tickets', 'alerts_monitoring']);
    expect(updateAiAgentSchema.parse({ toolCapabilitiesChosen: [] }).toolCapabilitiesChosen).toEqual([]);
    expect(previewAiAgentSchema.safeParse({ kind: 'triage', toolCapabilitiesChosen: ['tickets'] }).success).toBe(true);
  });

  it("refuses 'Tickets', 'tickets-1' and '' on create and update", () => {
    for (const bad of ['Tickets', 'tickets-1', '']) {
      expect(createAiAgentSchema.safeParse({ ...base, toolCapabilitiesChosen: [bad] }).success).toBe(false);
      expect(updateAiAgentSchema.safeParse({ toolCapabilitiesChosen: [bad] }).success).toBe(false);
    }
  });

  it('accepts 64 ids and refuses 65', () => {
    expect(createAiAgentSchema.safeParse({ ...base, toolCapabilitiesChosen: ids(64) }).success).toBe(true);
    expect(createAiAgentSchema.safeParse({ ...base, toolCapabilitiesChosen: ids(65) }).success).toBe(false);
    expect(updateAiAgentSchema.safeParse({ toolCapabilitiesChosen: ids(64) }).success).toBe(true);
    expect(updateAiAgentSchema.safeParse({ toolCapabilitiesChosen: ids(65) }).success).toBe(false);
  });
});
