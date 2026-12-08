// apps/api/src/services/aiAgents/agentToolGrants.contract.test.ts
/**
 * Agent tool grants W1 (#13236, spec 2026-12-04-agent-tool-grants-spec.md).
 *
 * Three contract pins on the agent tool allowlist:
 *
 *  1. The payload bound (`AI_AGENT_TOOL_ALLOWLIST_MAX`) holds everything the
 *     capability picker can select, with 25% headroom, through the real
 *     validators. An AI tool wave that grows the catalog past it goes red
 *     HERE, in that wave's PR, not in a customer's picker.
 *  2. The set of single-operation mutating tools (stored as BARE names) is
 *     frozen: giving one an action discriminator would silently widen every
 *     agent that holds the bare name (spec §5.5).
 *  3. An operation the agent was not given is denied by the allowlist, and by
 *     nothing else, in every partner/organization combination — the
 *     merge-plus-guardrail "an operation added later is not granted" pin
 *     (spec §3.6), through `mergeAgentPolicies` and `checkAgentGuardrails`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_FEATURE_KEYS } from '@breeze/shared';
import {
  AGENT_PICKER_FLOW_ENTRIES_MAX,
  ALERT_SEVERITIES,
  AI_AGENT_TOOL_ALLOWLIST_MAX,
  AI_AGENT_TOOL_REF_MAX_LENGTH,
  WISP_RESTART_SERVICE_NAMES_MAX,
  WISP_SERVICE_NAME_MAX,
  createAiAgentSchema,
  previewAiAgentSchema,
  updateAiAgentSchema,
  type AgentToolCatalogDto,
  type AgentToolCatalogToolDto,
} from '@breeze/shared';
import '../aiTools'; // populates the registry
import {
  checkAgentGuardrails,
  TIER1_NON_READONLY_TOOLS,
  TOOL_ACTION_INPUT_KEYS,
  type AgentGuardrailPolicy,
} from '../aiGuardrails';
import { FLOW_TOOL_PREFIX, isFlowToolName } from '../flows/toolNames';
import { buildAgentToolCatalog } from './agentToolCatalog';
import { mergeAgentPolicies, normalizeAgentPolicy } from './effectivePolicy';

type CatalogOperation = { tool: AgentToolCatalogToolDto; key: string; action: string | null };

/** The mutating operations of a catalog, in catalog order — exactly what the picker writes when every capability is ticked. */
function mutatingOperations(catalog: AgentToolCatalogDto): CatalogOperation[] {
  return catalog.tools.flatMap((tool) =>
    tool.operations.filter((op) => !op.readOnly).map((op) => ({ tool, key: op.key, action: op.action })));
}

// This classification covers every registered tool. Tools owned by a hidden feature (feature
// maturity registry) leave the catalog until previewed; aiToolFeatureMaturity.contract.test.ts
// covers that, so this file previews every hidden feature.
const PREVIEW_ALL = HIDDEN_FEATURE_KEYS.join(',');
vi.stubEnv('BREEZE_PREVIEW_FEATURES', PREVIEW_ALL);
const catalog = buildAgentToolCatalog();
const catalogKeys = mutatingOperations(catalog).map((op) => op.key);

const SLUG_LENGTH = 48; // the flow slug rule's maximum (`flows/toolNames.ts`)
const flowEntries = Array.from({ length: AGENT_PICKER_FLOW_ENTRIES_MAX }, (_, i) =>
  `${FLOW_TOOL_PREFIX}f${'a'.repeat(SLUG_LENGTH - 4)}${String(i).padStart(3, '0')}`);

function issuePaths(result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }): PropertyKey[][] {
  return result.error?.issues.map((issue) => issue.path) ?? [];
}

const parsers: Array<[string, (toolAllowlist: string[]) => ReturnType<typeof updateAiAgentSchema.safeParse>]> = [
  ['createAiAgentSchema', (toolAllowlist) => createAiAgentSchema.safeParse({ kind: 'triage', name: 'Triage', mode: 'shadow', ownerScope: 'partner', toolAllowlist })],
  ['updateAiAgentSchema', (toolAllowlist) => updateAiAgentSchema.safeParse({ toolAllowlist })],
  ['previewAiAgentSchema', (toolAllowlist) => previewAiAgentSchema.safeParse({ kind: 'triage', mode: 'shadow', ownerScope: 'partner', toolAllowlist })],
];

describe('the allowlist bound holds everything the picker can select (#13236 W1, T1.2)', () => {
  const whole = [...catalogKeys, ...flowEntries];

  it('the catalog has mutating operations, none duplicated, and the flow entries are real flow tool names at maximum length', () => {
    expect(catalogKeys.length).toBeGreaterThan(0);
    expect(new Set(catalogKeys).size).toBe(catalogKeys.length);
    expect(flowEntries.every(isFlowToolName)).toBe(true);
    expect(new Set(flowEntries).size).toBe(AGENT_PICKER_FLOW_ENTRIES_MAX);
    expect(flowEntries.every((name) => name.length === FLOW_TOOL_PREFIX.length + SLUG_LENGTH)).toBe(true);
  });

  it('every catalog operation plus the picker\'s flow entries fits the allowlist bound with 25% headroom, through the real validators', () => {
    const needed = Math.ceil(whole.length * 1.25);
    console.info(`[agentToolGrants] catalog mutating operations=${catalogKeys.length}, picker flow entries=${flowEntries.length}, with 25% headroom=${needed}, bound=${AI_AGENT_TOOL_ALLOWLIST_MAX}`);
    expect(
      needed <= AI_AGENT_TOOL_ALLOWLIST_MAX,
      `${catalogKeys.length} catalog operations + ${flowEntries.length} flow entries = ${whole.length}; with 25% headroom ${needed} > AI_AGENT_TOOL_ALLOWLIST_MAX (${AI_AGENT_TOOL_ALLOWLIST_MAX}). `
        + 'Raise AI_AGENT_TOOL_ALLOWLIST_MAX in packages/shared/src/validators/aiAgents.ts in this PR.',
    ).toBe(true);

    for (const [name, parse] of parsers) {
      const parsed = parse(whole);
      expect(parsed.success, `${name} refused the whole selectable set`).toBe(true);
      expect((parsed.data as { toolAllowlist?: string[] }).toolAllowlist).toEqual(whole);
    }
  });

  it('control: the whole selectable set padded to one past the bound is refused at exactly the array path', () => {
    const padded = [...whole, ...Array.from({ length: AI_AGENT_TOOL_ALLOWLIST_MAX + 1 - whole.length }, (_, i) => `filler_${i}`)];
    expect(padded).toHaveLength(AI_AGENT_TOOL_ALLOWLIST_MAX + 1);
    for (const [, parse] of parsers) {
      const parsed = parse(padded);
      expect(parsed.success).toBe(false);
      expect(issuePaths(parsed)).toEqual([['toolAllowlist']]);
    }
  });

  it('every catalog key fits the per-entry length bound', () => {
    const longest = [...catalogKeys, ...flowEntries].reduce((a, b) => (b.length > a.length ? b : a));
    console.info(`[agentToolGrants] longest selectable entry: ${longest.length} characters (bound ${AI_AGENT_TOOL_REF_MAX_LENGTH})`);
    expect(catalogKeys.filter((key) => key.length > AI_AGENT_TOOL_REF_MAX_LENGTH)).toEqual([]);
    expect(longest.length).toBeLessThanOrEqual(AI_AGENT_TOOL_REF_MAX_LENGTH);
  });

  // ASCII filler: zod counts characters, not bytes, so the same limits filled
  // with multi-byte characters (or long `supervisedActionKeys`, which carry no
  // per-entry bound) can still exceed 1 MiB. This pins the ASCII case only.
  it('a maximal ASCII create body serializes to less than the 1 MiB request body limit', () => {
    const guid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const guids = (n: number) => Array.from({ length: n }, (_, i) => guid(i));
    const strings = (n: number, len: number, seed: string) =>
      Array.from({ length: n }, (_, i) => `${seed}${String(i).padStart(4, '0')}`.padEnd(len, 'x'));
    const entry = (i: number) => `t${String(i).padStart(5, '0')}`.padEnd(AI_AGENT_TOOL_REF_MAX_LENGTH, 'x');
    const body = {
      kind: 'triage',
      name: 'n'.repeat(120),
      ownerScope: 'partner',
      enabled: true,
      mode: 'shadow',
      offeringId: guid(1),
      toolAllowlist: Array.from({ length: AI_AGENT_TOOL_ALLOWLIST_MAX }, (_, i) => entry(i)),
      protectedResources: {
        services: strings(200, 128, 's'),
        paths: strings(200, 512, 'p'),
        registryKeys: strings(200, 512, 'r'),
        deviceTags: strings(100, 64, 'd'),
      },
      triggers: {
        alertSeverities: [...ALERT_SEVERITIES],
        alertRuleIds: guids(200),
        alertCategories: strings(50, 100, 'c'),
        siteIds: guids(500),
        deviceGroupIds: guids(500),
        deviceTags: strings(100, 64, 'g'),
        ticketCategories: strings(100, 100, 'k'),
        ticketPriorities: ['low', 'normal', 'high', 'urgent'],
        anomalyTypes: strings(20, 40, 'a'),
        metricNames: strings(50, 120, 'm'),
      },
      recipients: { userIds: guids(100), roleIds: guids(100) },
      actAssets: {
        scriptIds: guids(50),
        // `supervisedActionKeys` entries carry no length bound of their own
        // (out of scope for W1); measured at the allowlist's per-entry bound.
        supervisedActionKeys: Array.from({ length: 50 }, (_, i) => entry(i)),
        wispActAllowed: false,
        wispRestartServiceNames: strings(WISP_RESTART_SERVICE_NAMES_MAX, WISP_SERVICE_NAME_MAX, 'w'),
      },
      instructions: 'i'.repeat(2000),
      cooldownSeconds: 86400,
    };
    const parsed = createAiAgentSchema.safeParse(body);
    expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    console.info(`[agentToolGrants] maximal create body: ${bytes} bytes`);
    expect(bytes).toBeLessThan(1024 * 1024);
  });
});

/**
 * The names, sorted, of tools whose mutating operations are exactly one
 * operation with no action discriminator. Such a tool is stored as its BARE
 * name, and a bare name admits every action of the tool.
 */
function singleOperationMutatingTools(source: AgentToolCatalogDto): string[] {
  return source.tools
    .filter((tool) => {
      const mutating = tool.operations.filter((op) => !op.readOnly);
      return mutating.length === 1 && mutating[0]!.action === null;
    })
    .map((tool) => tool.name)
    .sort();
}

/**
 * Spec §5.5. Every tool here is stored in agent allowlists as a BARE name,
 * and a bare name admits every action of the tool. Giving one of these tools
 * an action discriminator therefore WIDENS every agent that holds it —
 * including runs already admitted (their policy snapshot keeps the bare name,
 * `runService.ts`, and dispatch reads the snapshot, `runLoop.ts`) and grants
 * written later by clients that still write the bare name. The remedy is to
 * ship the new shape under a NEW tool name. Anything else needs its own
 * reviewed plan covering admitted runs and older clients; rewriting stored
 * rows alone is not enough. Adding a new single-operation tool also fails
 * the pin: adding its name here is the deliberate acknowledgement.
 */
const SINGLE_OPERATION_MUTATING_TOOLS: readonly string[] = [
  'acknowledge_network_device', 'analyze_screen', 'apply_configuration_policy', 'assign_security_training',
  'cancel_check_in', 'cancel_script_execution', 'capture_agent_pprof', 'collect_evidence',
  'configure_network_baseline', 'create_incident', 'create_remote_session', 'create_watch', 'delete_tenant',
  'detect_log_correlations', 'diagnose_connectivity', 'execute_containment', 'execute_dr_plan',
  'execute_playbook', 'get_monitor_activity', 'instant_boot_vm', 'link_entity', 'list_deliverables',
  'network_discovery', 'probe_network_asset', 'raise_concern', 'reliability_feedback',
  'remediate_software_violation', 'remediate_vulnerability', 'remember', 'remove_configuration_policy_assignment',
  'request_elevation', 'reset_monitor_escalation', 'resolve_concern', 'resolve_device_context', 'restore_as_vm',
  'restore_c2c_items', 'restore_hyperv_vm', 'restore_mssql_database', 'restore_snapshot', 'revoke_elevation',
  'run_script', 's1_isolate_device', 'schedule_check_in', 'set_agent_log_level', 'set_device_context',
  'snooze_concern', 'sync_edr_data', 'sync_huntress_data', 'take_screenshot', 'test_webhook',
  'trigger_agent_restart', 'trigger_agent_upgrade', 'trigger_backup', 'trigger_c2c_sync', 'trigger_hyperv_backup',
  'trigger_mssql_backup', 'trigger_vault_sync', 'verify_mssql_backup', 'workspace_cancel', 'workspace_collect',
  'workspace_run', 'workspace_stage',
];

const SINGLE_OPERATION_RULE =
  'A single-operation mutating tool is stored as a bare name, and a bare name admits every action. '
  + 'Giving it an action discriminator widens every agent (and every admitted run snapshot) that holds it: '
  + 'ship the new shape under a new tool name. Adding a single-operation tool: add its name to '
  + 'SINGLE_OPERATION_MUTATING_TOOLS (spec 2026-12-04-agent-tool-grants-spec.md §5.5).';

function syntheticTool(name: string, ops: Array<{ action: string | null; readOnly: boolean }>): AgentToolCatalogToolDto {
  return {
    name,
    capability: 'files_disk',
    tier: 3,
    readOnly: ops.every((op) => op.readOnly),
    operations: ops.map((op) => ({
      key: op.action === null ? name : `${name}:${op.action}`,
      action: op.action,
      tier: op.readOnly ? 1 : 3,
      readOnly: op.readOnly,
      policyDecidable: false,
      actEligible: false,
      actRequiresAuthorizedScripts: false,
    })),
  };
}

describe('single-operation bare-name pin (#13236 W1, T1.3)', () => {
  it('the helper lists exactly the tools whose one mutating operation has no action', () => {
    const synthetic: AgentToolCatalogDto = {
      ...catalog,
      tools: [
        syntheticTool('one_bare_mutation', [{ action: null, readOnly: false }]),
        syntheticTool('two_mutations', [{ action: 'a', readOnly: false }, { action: 'b', readOnly: false }]),
        syntheticTool('preview_and_execute', [{ action: 'preview', readOnly: true }, { action: 'execute', readOnly: false }]),
        syntheticTool('bare_read_only', [{ action: null, readOnly: true }]),
      ],
    };
    expect(singleOperationMutatingTools(synthetic)).toEqual(['one_bare_mutation']);
  });

  it('the catalog\'s single-operation mutating tools are exactly the frozen list', () => {
    expect(singleOperationMutatingTools(catalog), SINGLE_OPERATION_RULE).toEqual(SINGLE_OPERATION_MUTATING_TOOLS);
  });

  it('control: a listed tool that gains a second mutating action fails the comparison', () => {
    const victim = SINGLE_OPERATION_MUTATING_TOOLS[0];
    expect(victim, 'the frozen list must be non-empty for this control to mean anything').toBeDefined();
    const mutated: AgentToolCatalogDto = {
      ...catalog,
      tools: catalog.tools.map((tool) => (tool.name === victim
        ? syntheticTool(tool.name, [{ action: 'first', readOnly: false }, { action: 'second', readOnly: false }])
        : tool)),
    };
    const listed = singleOperationMutatingTools(mutated);
    expect(listed).not.toContain(victim);
    expect(listed).not.toEqual(SINGLE_OPERATION_MUTATING_TOOLS);
    expect(listed).toEqual(SINGLE_OPERATION_MUTATING_TOOLS.filter((name) => name !== victim));
  });
});

// ── T1.4: an operation the agent was not given is denied by the allowlist ──

/** A stored `ai_agents` row's policy fields, as `normalizeAgentPolicy` reads them. */
function agentRow(toolAllowlist: string[]): Parameters<typeof normalizeAgentPolicy>[0] {
  return {
    enabled: true,
    mode: 'shadow',
    toolAllowlist,
    protectedResources: {},
    limits: {},
    triggers: {},
    recipients: {},
    actAssets: {},
    instructions: null,
    cooldownSeconds: 900,
  } as unknown as Parameters<typeof normalizeAgentPolicy>[0];
}

/** The effective policy a run gets, turned into the guardrail policy the way `runLoop.ts` builds it. */
function guardrailPolicyFor(partner: string[], org: string[] | null): AgentGuardrailPolicy {
  const { effective } = mergeAgentPolicies(
    normalizeAgentPolicy(agentRow(partner)),
    org ? normalizeAgentPolicy(agentRow(org)) : null,
  );
  return {
    enabled: effective.enabled,
    mode: effective.mode,
    toolAllowlist: effective.toolAllowlist,
    protectedResources: effective.protectedResources,
    deviceId: 'dev-1',
    deviceSiteId: 'site-a',
  };
}

function check(op: CatalogOperation, partner: string[], org: string[] | null) {
  const input: Record<string, unknown> = { deviceId: 'dev-1' };
  if (op.action !== null) input[TOOL_ACTION_INPUT_KEYS[op.tool.name] ?? 'action'] = op.action;
  const result = checkAgentGuardrails(op.tool.name, input, guardrailPolicyFor(partner, org));
  return { disposition: result.disposition, reason: result.reason };
}

const DENY = (op: CatalogOperation) => ({
  disposition: 'deny',
  reason: `Tool "${op.tool.name}"${op.action ? `:${op.action}` : ''} is not in the agent's allowlist`,
});

const GRANTED = (op: CatalogOperation) => (TIER1_NON_READONLY_TOOLS.has(op.tool.name)
  ? { disposition: 'allow', reason: undefined }
  : { disposition: 'propose', reason: `Tool "${op.tool.name}" mutates; shadow mode records a proposal instead of executing` });

/** The rest of X's capability: every mutating key of the capability except X, in catalog order. */
function restOfCapability(op: CatalogOperation): string[] {
  return mutatingOperations(catalog)
    .filter((other) => other.tool.capability === op.tool.capability && other.key !== op.key)
    .map((other) => other.key);
}

function sixCases(op: CatalogOperation) {
  const L = restOfCapability(op);
  const LX = [...L, op.key];
  return [
    { name: 'partner baseline only, not granted', partner: L, org: null, expected: DENY(op) },
    { name: 'partner baseline only, granted', partner: LX, org: null, expected: GRANTED(op) },
    { name: 'neither', partner: L, org: L, expected: DENY(op) },
    { name: 'partner only', partner: LX, org: L, expected: DENY(op) },
    { name: 'organization only', partner: L, org: LX, expected: DENY(op) },
    { name: 'both', partner: LX, org: LX, expected: GRANTED(op) },
  ];
}

/**
 * Operations a fully granted agent would be denied BEFORE the allowlist is
 * read (for example an input this fixture cannot carry, or a ticket-only
 * path). They would be outside what this pin claims. Empty today: every
 * mutating operation reaches the allowlist. A new entry fails the pin, so a
 * newly gated operation is a deliberate edit.
 */
const GATED_BEFORE_ALLOWLIST: Readonly<Record<string, string>> = {};

describe('an operation the agent was not given is denied by the allowlist, in every partner/organization combination (#13236 W1, T1.4)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', PREVIEW_ALL);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const operations = mutatingOperations(catalog);

  function gatedBeforeAllowlist(): Record<string, string> {
    const gated: Record<string, string> = {};
    for (const op of operations) {
      const LX = [...restOfCapability(op), op.key];
      const result = check(op, LX, LX);
      const expected = GRANTED(op);
      if (result.disposition !== expected.disposition || result.reason !== expected.reason) {
        gated[op.key] = result.reason ?? `(no reason; disposition ${result.disposition})`;
      }
    }
    return gated;
  }

  it('the operations denied before the allowlist are exactly the frozen map', () => {
    expect(gatedBeforeAllowlist()).toEqual(GATED_BEFORE_ALLOWLIST);
  });

  it('every other mutating operation is denied by the allowlist unless both rows hold it', () => {
    const covered = operations.filter((op) => !(op.key in GATED_BEFORE_ALLOWLIST));
    console.info(`[agentToolGrants] T1.4 covers ${covered.length} of ${operations.length} mutating operations; ${Object.keys(GATED_BEFORE_ALLOWLIST).length} are gated before the allowlist`);
    expect(covered.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const op of covered) {
      for (const c of sixCases(op)) {
        const actual = check(op, c.partner, c.org);
        if (actual.disposition !== c.expected.disposition || actual.reason !== c.expected.reason) {
          failures.push(`${op.key} [${c.name}]: expected ${JSON.stringify(c.expected)}, got ${JSON.stringify(actual)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('a tool with a read-only preview and one named mutation (disk_cleanup:execute) holds all six cases', () => {
    const op = operations.find((candidate) => candidate.key === 'disk_cleanup:execute');
    expect(op).toBeDefined();
    expect(op!.tool.operations.map((o) => [o.key, o.readOnly])).toEqual([
      ['disk_cleanup:execute', false],
      ['disk_cleanup:preview', true],
    ]);
    expect(GATED_BEFORE_ALLOWLIST).not.toHaveProperty('disk_cleanup:execute');
    for (const c of sixCases(op!)) expect(check(op!, c.partner, c.org), c.name).toEqual(c.expected);
  });

  it('bare entries keep their meaning (spec decision 6, #13198)', () => {
    // A multi-action tool whose first mutating operation the gate reaches.
    const tool = catalog.tools.find((t) => {
      const mutating = t.operations.filter((o) => !o.readOnly);
      return mutating.length >= 2 && mutating.every((o) => o.action !== null) && !(mutating[0]!.key in GATED_BEFORE_ALLOWLIST)
        && !TIER1_NON_READONLY_TOOLS.has(t.name);
    });
    expect(tool).toBeDefined();
    const first = tool!.operations.find((o) => !o.readOnly)!;
    const op: CatalogOperation = { tool: tool!, key: first.key, action: first.action };
    const L = restOfCapability(op);
    // A bare partner entry admits the operation with no organization row.
    expect(check(op, [...L, tool!.name], null)).toEqual(GRANTED(op));
    // A bare partner entry against a scoped organization row: the
    // intersection keeps only the organization's scoped entries — so X is
    // denied while another operation of the same tool in L is still granted.
    expect(check(op, [tool!.name], L)).toEqual(DENY(op));
    const sibling = tool!.operations.find((o) => !o.readOnly && o.key !== op.key)!;
    const siblingOp: CatalogOperation = { tool: tool!, key: sibling.key, action: sibling.action };
    expect(L).toContain(sibling.key);
    expect(check(siblingOp, [tool!.name], L)).toEqual(GRANTED(siblingOp));
  });
});
