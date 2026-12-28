import { AI_SYSTEM_PROMPT_BASE, AI_SYSTEM_PROMPT_TAIL } from './aiAgentSystemPrompt';
import { AI_SYSTEM_PROMPT_DIAGNOSIS } from './aiAgentDiagnosisPrompt';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { AI_TOOL_DOMAINS, AI_TOOL_DOMAIN_LABELS, AI_RECORD_KINDS, HIDDEN_FEATURE_KEYS, type AiPageContext } from '@breeze/shared';
import './aiTools'; // populates the registry
import { getAllRegisteredToolNamesIncludingHidden } from './aiTools';
import { buildBreezeSdkTools, listChatSurfaceToolNames } from './aiAgentSdkTools';
import {
  composeStaticSystemPrompt, DOMAIN_NOTES, DOMAIN_VOCABULARY, listToolIndex, MAX_INLINE_ACTIONS, pageContextToolDomains,
  renderAlwaysOnIndex, renderDomainBlock, renderDomainNote, renderMcpDomainIndex, renderPageContextToolBlocks, renderToolIndexByDomain, resolveToolIndexMode,
} from './aiToolIndex';

const PAGE_FIXTURES = {
  device: { type: 'device', id: 'dddddddd-1111-4222-8333-444455556666', hostname: 'WS-01' },
  alert: { type: 'alert', id: 'aaaaaaaa-1111-4222-8333-444455556666', title: 'Disk full' },
  dashboard: { type: 'dashboard' },
  custom: { type: 'custom', label: 'billing devices scripts', data: { domain: 'billing' } },
  topology: { type: 'topology', siteId: 'bbbbbbbb-1111-4222-8333-444455556666', subject: { kind: 'node', id: 'node-1' }, view: 'overview', graphRevision: 'rev-1' },
} as const satisfies Record<Exclude<AiPageContext['type'], 'record'>, AiPageContext>;
const RECORD_PAGES = AI_RECORD_KINDS.map((kind) => ({
  type: 'record' as const, kind, id: 'dddddddd-1111-4222-8333-444455556666',
  label: 'devices scripts security', orgId: 'aaaaaaaa-1111-4222-8333-444455556666',
}));

const COVERAGE_BURNDOWN_TOOLS = [
  ['Tickets & time', 'list_time_entries'],
  ['Tickets & time', 'get_running_timer'],
  ['Tickets & time', 'get_timesheet'],
  ['Accounts', 'list_org_contacts'],
  ['Accounts', 'list_sites'],
  ['Accounts', 'get_site'],
  ['Monitoring & alerts', 'list_incidents'],
  ['Monitoring & alerts', 'list_remediation_suggestions'],
  ['Network', 'list_network_assets'],
  ['Network', 'get_network_asset'],
  ['AI agents', 'list_ai_agents'],
  ['AI agents', 'list_ai_agent_runs'],
  ['AI agents', 'get_ai_agent_run'],
] as const;

describe('integrations vocabulary', () => {
  // Cloud Backup is a hidden feature (feature maturity registry, c2c_backup); its tools leave the
  // chat surface while hidden, so the always-on index does not name it either.
  it('does not name cloud-to-cloud backup', () => {
    expect(DOMAIN_VOCABULARY.integrations.toLowerCase()).not.toContain('cloud-to-cloud');
  });
});

describe('A-W06 tool discoverability', () => {
  it.each(COVERAGE_BURNDOWN_TOOLS)('renders %s tool %s under its domain', (label, name) => {
    const text = renderToolIndexByDomain(listChatSurfaceToolNames());
    const line = text.split('\n').find((entry) => entry.startsWith(`- **${label}**: `));
    expect(line?.slice(`- **${label}**: `.length).split(', ')).toContain(name);
  });

  it('documents all 13 tools exactly once as Tier 1 table rows', () => {
    const docs = readFileSync(new URL('../../../docs/src/content/docs/features/mcp-server.mdx', import.meta.url), 'utf8');
    const rows = docs.split('\n').filter((line) => line.startsWith('| `'));
    const missingOrIncorrect = COVERAGE_BURNDOWN_TOOLS.map(([, name]) => name).filter((name) => {
      const matches = rows.filter((row) => row.startsWith(`| \`${name}\` |`));
      return matches.length !== 1 || !matches[0]?.startsWith(`| \`${name}\` | 1 | `);
    });
    expect(missingOrIncorrect, 'missing, duplicate, or incorrectly tiered A-W06 documentation rows').toEqual([]);
  });
});

describe('renderToolIndexByDomain (A-W02)', () => {
  const names = listChatSurfaceToolNames();
  const text = renderToolIndexByDomain(names);

  it('renders domains in spec order under the standing heading', () => {
    expect(text.startsWith('## Available Tools by Domain\n')).toBe(true);
    const labelsInOrder = text.match(/^- \*\*([^*]+)\*\*: /gm)!.map((l) => l.replace(/^- \*\*|\*\*: $/g, ''));
    const expected = AI_TOOL_DOMAINS
      .filter((d) => listToolIndex(names).some((e) => e.domain === d))
      .map((d) => AI_TOOL_DOMAIN_LABELS[d]);
    expect(labelsInOrder).toEqual(expected);
  });

  it('lists every chat-callable tool exactly once and mentions nothing unavailable', () => {
    const mentioned = text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? [];
    const set = new Set(names);
    const unknown = mentioned.filter((m) => !set.has(m) && !isActionToken(text, m));
    expect(unknown).toEqual([]);
    const listed = text.split('\n').filter((line) => line.startsWith('- **')).join('\n')
      .match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? [];
    for (const n of names) expect(listed.filter((token) => token === n).length, n).toBe(1);
  });

  it('keeps the vulnerability tools findable with CVE vocabulary (#2605 pin moves here)', () => {
    expect(text).toContain('get_vulnerability_report');
    expect(text).toContain('get_device_vulnerabilities');
    expect(text).toContain('remediate_vulnerability');
    expect(text).toMatch(/CVE/);
  });

  it('carries vulnerability disambiguation and the empty-report caveat', () => {
    expect(DOMAIN_NOTES.patching).toContain('get_security_posture');
    expect(DOMAIN_NOTES.patching).toContain('manage_patches');
    expect(DOMAIN_NOTES.patching).toMatch(/no (?:correlated findings|findings are currently correlated)/);
    expect(DOMAIN_NOTES.patching).toContain('no vulnerabilities');
    expect(text).toContain(DOMAIN_NOTES.patching);
  });

  it.each([
    ['get_vulnerability_report'],
    ['manage_patches'],
    ['get_vulnerability_report', 'manage_patches'],
    ['get_vulnerability_report', 'get_security_posture'],
  ])('only mentions available tools in restricted indexes: %j', (...subset) => {
    const restricted = renderToolIndexByDomain(subset);
    const registered = new Set(getAllRegisteredToolNamesIncludingHidden());
    const mentioned = restricted.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? [];
    expect(mentioned.filter((token) => registered.has(token) && !subset.includes(token))).toEqual([]);
    expect(restricted).toContain('no vulnerabilities');
    expect(restricted).toMatch(/no (?:correlated findings|findings are currently correlated)/);
  });

  it('places named patch prerequisites in the patching domain', () => {
    expect(DOMAIN_NOTES.patching).toContain('manage_update_rings');
    expect(DOMAIN_NOTES.patching).toContain('manage_policy_feature_link');
    expect(DOMAIN_NOTES.patching).toContain('featurePolicyId');
    expect(DOMAIN_NOTES.patching).toContain('third-party patch sources');
    expect(DOMAIN_NOTES.security ?? '').not.toContain('update ring');
  });

  it('filters patch prerequisites when either named tool is absent', () => {
    const both = renderToolIndexByDomain(['manage_update_rings', 'manage_policy_feature_link']);
    expect(both).toContain('featurePolicyId');
    expect(both).toContain('third-party patch sources');
    const rings = renderToolIndexByDomain(['manage_update_rings']);
    expect(rings).not.toContain('featurePolicyId');
    expect(rings).toContain('third-party patch sources');
    const links = renderToolIndexByDomain(['manage_policy_feature_link', 'manage_patches']);
    expect(links).not.toContain('featurePolicyId');
    expect(links).not.toContain('third-party patch sources');
  });

  it('filters execution lookup guidance when get_script_execution is absent', () => {
    expect(DOMAIN_NOTES.scripts).toContain('get_script_execution');
    expect(renderToolIndexByDomain(['get_script_execution'])).toContain('external runs');
    expect(renderToolIndexByDomain(['run_script'])).not.toContain('external runs');
  });

  // Full-control W02 (#6756), Todd 2026-10-22 option 2: action lists collapse
  // to "(N actions)" at 8+ actions so the 7 PSA/billing write tools fit the
  // index ceiling. Renderer only — the names stay in each tool's schema.
  it('inlines up to 7 action names and collapses 8+ to a count', () => {
    expect(MAX_INLINE_ACTIONS).toBe(7);
    const all = listToolIndex(getAllRegisteredToolNamesIncludingHidden());
    // No registered tool has exactly 7 actions today, so pin the largest one
    // that still inlines; the constant assertion above covers the boundary.
    const inline = all.filter((e) => e.actions.length > 0 && e.actions.length <= 7)
      .sort((a, b) => b.actions.length - a.actions.length)[0];
    const eight = all.find((e) => e.actions.length === 8);
    expect(inline, 'need a registered tool with 1-7 actions').toBeDefined();
    expect(eight, 'need a registered tool with exactly 8 actions').toBeDefined();
    expect(inline!.actions.length).toBeGreaterThanOrEqual(5);
    expect(eight!.actions).toHaveLength(8);
    expect(renderToolIndexByDomain([inline!.name])).toContain(`${inline!.name} (${inline!.actions.join('/')})`);
    const collapsed = renderToolIndexByDomain([eight!.name]);
    expect(collapsed).toContain(`${eight!.name} (8 actions)`);
    expect(collapsed).not.toContain(eight!.actions.join('/'));
  });

  it('skips names that have no domain instead of throwing', () => {
    expect(listToolIndex(['query_devices', 'propose_action_plan', 'not_a_tool']).map((e) => e.name)).toEqual(['query_devices']);
  });

  // Budget history: A-W02 set 5 KB; topology M4's chat tools
  // (diagnose_connectivity, get_diagnostic_run, get_link_evidence,
  // get_topology) took it to 5.5 KB (5188 bytes) after the DOMAIN_NOTES prose
  // had already been tightened once.
  it('keeps every note under 400 chars and records the retired whole-index ceiling', () => {
    // Ceiling raised to 6.5 KB (#6755; raised again to 6.75 KB for W02, below): W01 wired 32 more chat-callable tools
    // (measured 119280 -> 140468 registry bytes, see
    // docs/superpowers/specs/ai-mcp/2026-09-17-agent-tool-efficiency-baseline.md
    // "Full-control W01 (#6755) delta"), which legitimately grows this
    // by-domain index text; W01 records prompt-size growth rather than gating
    // on it (spec D5), so the budget moves with it instead of masking a real,
    // intended addition. Topology M4 + W01 together measure 6310 bytes (the two
    // growths are additive: each tool adds its name to its domain line).
    // Any further raise needs a prompt-size review, not a bump.
    // #8167 W03: `edr_endpoint_action (isolate/unisolate/scan)` on the
    // Integrations line adds 46 bytes (6677 vs the 6656 limit). Paid for by
    // dropping the patching note's "Approve patches before install." (names no
    // tool), not by raising the ceiling. W03 PR-B's `sync_edr_data` (+15 bytes)
    // was absorbed by further tightening the scripts note.
    // #8742 W02: `send_endpoint_message (send/list/get)` on the Tickets line
    // took it to 6684. Paid for by tightening the scripts note's wording (same
    // guidance), not by raising the ceiling.
    // Trust Center W02i (`get_trust_page_status`) and #8584 (`list_device_restore_point_attempts`, Automations line)
    // are paid for by tightening the patching/scripts notes' wording (same guidance, same tools), not by raising the ceiling.
    // Tool Catalog W3 (#5218): +49 B flag-on (6576 -> 6625), 0 B default —
    // recorded in docs/superpowers/specs/ai-mcp/2026-09-17-agent-tool-efficiency-baseline.md
    // ("Tool Catalog W3 delta"). Both fit under the existing ceiling, so the
    // 6.75 KB raise signed off for W3 was not taken; the flag-on prompt is
    // gated too (below).
    // Full-control W02 (#6756): 7 PSA/billing write tools (+343 B) paid for in
    // part by MAX_INLINE_ACTIONS 8 -> 7 (Todd 2026-10-22, option 2; -245 B):
    // main 6576 / 6625 -> 6674 default / 6723 flag-on, still over 6656. So the
    // 6.75 KB raise (6912 B) was taken 2026-10-22 for W02 (Todd, option 1);
    // the W3 sign-off was re-used. Headroom ~238 B default / ~189 B flag-on;
    // the manage_billing_catalog rename (D3) makes it 6682 / 6731 (~230 / ~181).
    // Any further raise needs a prompt-size review, not a bump.
    // W19 (#10065, closes #10062): this whole-index ceiling is RETIRED. The
    // chat no longer ships the whole index by default: it ships the always-on
    // domain index (renderAlwaysOnIndex) plus, on a device/alert page, at most
    // two per-domain blocks. Prompt size is now gated by the W19 bounds below
    // (B1 always-on < 2,560 B and invariant under catalog growth, B2 per-domain
    // block < 2,048 B, B3 worst page turn < 7,040 B). The legacy render is
    // still what AI_TOOL_INDEX=full ships; it is a kill switch pinned by
    // equivalence (B5), not a growth path, and no wave may raise a ceiling for
    // it. INDEX_BUDGET_BYTES stays as the B3 worst-turn limit.
    expect(INDEX_BUDGET_BYTES).toBe(7040);
    for (const note of Object.values(DOMAIN_NOTES)) expect(note!.length).toBeLessThanOrEqual(400);
  });

  it('with FLOWS_ENABLED=true the index lists the flow tools', () => {
    vi.stubEnv('FLOWS_ENABLED', 'true');
    try {
      const flagOn = renderToolIndexByDomain(listChatSurfaceToolNames());
      // Tool Catalog W04 (#5219, A11): +4 names (run_flow, list_flow_runs, get_flow_run,
      // cancel_flow_run) on the Scripts line. Measured against the W19 bounds with
      // FLOWS_ENABLED=true: always-on 2494 B (unchanged, < 2560), scripts block 363 -> 469 B
      // (flag off -> on, all eight flow tools; < 2048), largest block security 1268 B,
      // worst page turn 4423 B (alert page; device page 3999 -> 4105 B) < 7040.
      for (const name of [
        'draft_flow', 'get_flow', 'list_flows', 'validate_flow',
        'run_flow', 'list_flow_runs', 'get_flow_run', 'cancel_flow_run',
      ]) expect(flagOn).toContain(name);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // W06 R1 (#5221): Flows default ON, so the flag-off case is stated explicitly.
  it('with FLOWS_ENABLED=false the index never mentions the flow tools', () => {
    vi.stubEnv('FLOWS_ENABLED', 'false');
    try {
      const flagOff = renderToolIndexByDomain(listChatSurfaceToolNames());
      expect(flagOff).not.toMatch(/\b(draft_flow|validate_flow|get_flow|list_flows|run_flow|list_flow_runs|get_flow_run|cancel_flow_run)\b/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// #8883 W5: +128 B (6656 -> 6784) for the three ticket routing tools on the
// Tickets line (+112 B: list_ticket_routing_rules, test_ticket_routing_rule,
// manage_ticket_routing_rules (create/update/reorder/delete)); measured 6714
// default / 6763 flag-on. Every SDK tool must carry a searchHint, so a new
// tool cannot stay out of the index, and paying 112 B by rewriting other
// domains' notes would change unrelated guidance. Flagged for prompt-size
// review in the PR.
// #6263 W05 PR B (#6268): +128 B (6784 -> 6912) for `ioc_hunt
// (list_rule_sets/preview_sweep/list_sweeps/sweep_status/sweep/cancel_sweep/import_iocs)`
// on the Security line (+97 B); measured 6811 default / 6860 flag-on (6714 /
// 6763 before). Pre-authorized by Todd 2026-10-24 (Gate B 5); action names and
// other domains' notes left unchanged.
// Merge of #6756 W02 (+~7 tools) with main's 6912 B ceiling: measured 6917 default /
// 6966 flag-on; reconciled to 6.875 KB (7040 B), pre-authorized by Todd 2026-10-24/25.
const INDEX_BUDGET_BYTES = 6.875 * 1024;

/** Action tokens are rendered inside parentheses after a tool name; ignore those in the unknown-name check. */
function isActionToken(text: string, token: string): boolean {
  return new RegExp(`\\(([a-z0-9_]+/)*${token}(/[a-z0-9_]+)*\\)`).test(text);
}

/**
 * Guard for the A-W02 review finding: the generated index used to be
 * `TOOL_TIERS ∩ registry`, blind to the env gates `buildBreezeSdkTools`
 * applies for M365, Google Workspace and AI script authoring (and to the
 * script_builder-only tools never declared in this server at all). Checked
 * both with the flags OFF (default install) and ON, since the drift only
 * shows up on the OFF side.
 */
describe('the generated index tracks env-gated tool declarations (A-W02 review fix)', () => {
  const registered = new Set(getAllRegisteredToolNamesIncludingHidden());
  const fakeAuth = () => { throw new Error('must not invoke tool handlers'); };

  function declaredNames(): Set<string> {
    return new Set(
      buildBreezeSdkTools(fakeAuth as never)
        .map((t) => t.name)
        .filter((n) => registered.has(n)),
    );
  }

  /** Tool names the per-domain blocks advertise (W19: the union of blocks is
   *  what the model can be shown). Parsed per entry, so a tool name without
   *  an underscore (Wisp `recall`/`remember`) is counted too. */
  function advertisedNames(): Set<string> {
    const names = listChatSurfaceToolNames();
    return new Set(AI_TOOL_DOMAINS.flatMap((d) => blockEntries(renderDomainBlock(d, names))).filter((t) => registered.has(t)));
  }

  function assertNoDrift() {
    const declared = declaredNames();
    const advertised = advertisedNames();
    const advertisedButMute = [...advertised].filter((n) => !declared.has(n)).sort();
    const declaredButNotAdvertised = [...declared].filter((n) => !advertised.has(n)).sort();
    expect(advertisedButMute, 'advertised but not actually declared to the SDK').toEqual([]);
    expect(declaredButNotAdvertised, 'declared to the SDK but missing from the index').toEqual([]);
  }

  it('flags OFF (default install): advertised set matches what buildBreezeSdkTools declares', () => {
    assertNoDrift();
  });

  it('flags ON (M365 + Google Workspace + AI script authoring + Flows + Wisp): advertised set matches what buildBreezeSdkTools declares', () => {
    stubAllFlagsOn();
    try {
      assertNoDrift();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Preserve the exact static prefix previously assembled inline by buildSystemPrompt.
// W19: `lazy` (default) swaps the whole index for the always-on index; `full`
// (the kill switch) is the original composition byte for byte (B5).
describe('composeStaticSystemPrompt', () => {
  const names = listChatSurfaceToolNames();
  // #7582 appended the diagnosis + agent ground-truth block after the tail.
  const original = [AI_SYSTEM_PROMPT_BASE, renderToolIndexByDomain(names), AI_SYSTEM_PROMPT_TAIL, AI_SYSTEM_PROMPT_DIAGNOSIS].join('\n');
  const lazy = [AI_SYSTEM_PROMPT_BASE, renderAlwaysOnIndex(names), AI_SYSTEM_PROMPT_TAIL, AI_SYSTEM_PROMPT_DIAGNOSIS].join('\n');

  it('AI_TOOL_INDEX=full composes byte-identically to the original production static prompt (B5)', () => {
    expect(Buffer.from(composeStaticSystemPrompt(names, 'full'))).toEqual(Buffer.from(original));
    vi.stubEnv('AI_TOOL_INDEX', 'full');
    try {
      expect(Buffer.from(composeStaticSystemPrompt(names))).toEqual(Buffer.from(original));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('defaults to the lazy composition: base + always-on index + tail + diagnosis', () => {
    expect(Buffer.from(composeStaticSystemPrompt(names))).toEqual(Buffer.from(lazy));
    expect(Buffer.from(composeStaticSystemPrompt(names, 'lazy'))).toEqual(Buffer.from(lazy));
  });
});

/** Tool names in a per-domain block line: `- **Label**: a (x/y), b, c (9 actions)`. */
function blockEntries(block: string): string[] {
  if (!block) return [];
  const body = block.slice(block.indexOf('**: ') + 4);
  return body.split(', ').map((entry) => entry.replace(/ \(.*\)$/, ''));
}

const ALL_FLAGS_ON = {
  M365_ENABLED: 'true',
  GOOGLE_WORKSPACE_ENABLED: 'true',
  BREEZE_AI_SCRIPT_AUTHORING_ENABLED: 'true',
  FLOWS_ENABLED: 'true',
  DELEGANT_BASE_URL: 'https://delegant.example.com',
  // Wisp tools are declared only when wispEnabled() (all three).
  IS_HOSTED: 'true',
  BREEZE_AI_AGENTS_ENABLED: 'true',
  BREEZE_WISP_ENABLED: 'true',
} as const;

function stubAllFlagsOn(): void {
  for (const [k, v] of Object.entries(ALL_FLAGS_ON)) vi.stubEnv(k, v);
}

/**
 * The 38 tools full-control W03 (#6757) and W04 (#6758) wired into chat. The
 * simulated catalog `[...chat, ...FIXTURE_W03_W04]` was the post-wave catalog
 * while they were registered but undeclared; both waves have landed, so the
 * fixture is now EMPTY and `simulated` is the real chat catalog — the B1-B3
 * bounds below are measured on it directly.
 */
const W03_W04_WIRED = [
  // W03 (#6757)
  'manage_dr_plan', 'manage_hyperv_vm', 'manage_backup_profiles', 'manage_hyperv_checkpoints', 'configure_backup_sla',
  'configure_vault', 'restore_mssql_database', 'trigger_hyperv_backup', 'trigger_mssql_backup', 'verify_mssql_backup',
  'trigger_vault_sync', 'restore_hyperv_vm', 'restore_c2c_items', 'trigger_c2c_sync', 'restore_snapshot',
  'instant_boot_vm', 'execute_dr_plan', 'trigger_backup', 'restore_as_vm',
  // W04 (#6758)
  'remediate_sensitive_data', 'manage_peripheral_policy', 'registry_operations', 'manage_software_policy',
  'manage_scheduled_tasks', 'manage_browser_policy', 'manage_processes', 'remediate_software_violation',
  'configure_network_baseline', 'acknowledge_network_device', 'assign_security_training', 'create_remote_session',
  'trigger_agent_restart', 'trigger_agent_upgrade', 'execute_containment', 'request_elevation', 'collect_evidence',
  'revoke_elevation', 'create_incident',
] as const;
const FIXTURE_W03_W04: readonly string[] = [
];

const ALWAYS_ON_INDEX_BUDGET_BYTES = 2.5 * 1024;
const DOMAIN_BLOCK_BUDGET_BYTES = 2 * 1024;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('W19 lazy chat tool index (#10065)', () => {
  const registered = new Set(getAllRegisteredToolNamesIncludingHidden());
  const names = listChatSurfaceToolNames();
  const simulated = [...names, ...FIXTURE_W03_W04];
  const alwaysOn = renderAlwaysOnIndex(names);

  it('the W03/W04 fixture is empty: all 38 W03/W04 tools are registered and chat-declared (#6757, #6758)', () => {
    expect(FIXTURE_W03_W04).toHaveLength(0);
    expect(W03_W04_WIRED).toHaveLength(38);
    expect(W03_W04_WIRED.filter((n) => !registered.has(n)), 'renamed or removed tool').toEqual([]);
    // Tools owned by a hidden feature (feature maturity registry) are chat-declared once previewed.
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', HIDDEN_FEATURE_KEYS.join(','));
    try {
      const declared = listChatSurfaceToolNames();
      expect(W03_W04_WIRED.filter((n) => !declared.includes(n)), 'not chat-declared').toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(listToolIndex(W03_W04_WIRED).map((e) => e.name).sort()).toEqual([...W03_W04_WIRED].sort());
  });

  // B1 is a ceiling on curated prose, not only on tool growth: a new
  // DOMAIN_NOTES sentence or vocabulary word counts against it (66 B left at W19).
  it('B1: the always-on index is under 2.5 KB with flags off and with every flag on', () => {
    expect(bytes(alwaysOn)).toBeLessThan(ALWAYS_ON_INDEX_BUDGET_BYTES);
    stubAllFlagsOn();
    try {
      expect(bytes(renderAlwaysOnIndex(listChatSurfaceToolNames()))).toBeLessThan(ALWAYS_ON_INDEX_BUDGET_BYTES);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('B1 invariance: the (now empty) fixture changes the always-on index by 0 bytes', () => {
    expect(renderAlwaysOnIndex(simulated)).toBe(alwaysOn);
  });

  // W5 PR C (#5220, orchestrator amendment 6): flow tools (`flow__<slug>`)
  // are per-session dynamic descriptors, never rendered into the static
  // always-on index or any domain block. With FLOWS_ENABLED=true the
  // always-on index stays at the measured 2,528 B and the scripts block is
  // unchanged by any number of flow tools.
  it('flow tools never enter the index: always-on 2,528 B with flows on, blocks unchanged', () => {
    vi.stubEnv('FLOWS_ENABLED', 'true');
    try {
      const flagOnNames = listChatSurfaceToolNames();
      expect(flagOnNames.some((n) => n.startsWith('flow__'))).toBe(false);
      const flowNames = ['flow__disk_cleanup', 'flow__sweep_offline', 'flow__weekly_report'];
      const withFlows = [...flagOnNames, ...flowNames];
      expect(bytes(renderAlwaysOnIndex(flagOnNames))).toBe(2528);
      expect(renderAlwaysOnIndex(withFlows)).toBe(renderAlwaysOnIndex(flagOnNames));
      expect(renderDomainBlock('scripts', withFlows)).toBe(renderDomainBlock('scripts', flagOnNames));
      expect(renderToolIndexByDomain(withFlows)).not.toMatch(/flow__/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('B2: every per-domain block stays under 2 KB with the W03/W04 tools added', () => {
    for (const domain of AI_TOOL_DOMAINS) {
      expect(bytes(renderDomainBlock(domain, simulated)), domain).toBeLessThan(DOMAIN_BLOCK_BUDGET_BYTES);
    }
  });

  it('B3: no page turn\'s index text reaches the 7,040 B worst-turn bound', () => {
    for (const page of [...Object.values(PAGE_FIXTURES), ...RECORD_PAGES]) {
      const turn = bytes(renderAlwaysOnIndex(simulated)) + bytes(renderPageContextToolBlocks(page, simulated));
      expect(turn, page.type).toBeLessThan(INDEX_BUDGET_BYTES);
    }
  });

  it('B4: the per-domain blocks are exactly the legacy domain lines, so every chat tool is listed once', () => {
    const legacyLines = renderToolIndexByDomain(names).split('\n').filter((line) => line.startsWith('- **'));
    const blocks = AI_TOOL_DOMAINS.map((d) => renderDomainBlock(d, names)).filter((b) => b.length > 0);
    expect(blocks).toEqual(legacyLines);
    const listed = blocks.flatMap(blockEntries);
    expect([...listed].sort()).toEqual([...names].sort());
  });

  it('B4: the always-on index names no tool beyond its notes, and only declared ones', () => {
    for (const flagsOn of [false, true]) {
      if (flagsOn) stubAllFlagsOn();
      try {
        const declared = listChatSurfaceToolNames();
        const text = renderAlwaysOnIndex(declared);
        const mentioned = new Set((text.match(/\b[a-z][a-z0-9_]*\b/g) ?? []).filter((t) => registered.has(t)));
        const fromNotes = new Set(Object.values(DOMAIN_NOTES).join(' ').match(/\b[a-z][a-z0-9_]*\b/g) ?? []);
        expect([...mentioned].filter((t) => !declared.includes(t)), 'undeclared tool named').toEqual([]);
        expect([...mentioned].filter((t) => !fromNotes.has(t)), 'tool named outside DOMAIN_NOTES').toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    }
    for (const vocab of Object.values(DOMAIN_VOCABULARY)) {
      const words = vocab.match(/\b[a-z][a-z0-9_]*\b/g) ?? [];
      expect(words.filter((w) => registered.has(w)), vocab).toEqual([]);
    }
  });

  it('lists every present domain once, in spec order, with its vocabulary and no tool list', () => {
    expect(alwaysOn.startsWith('## Available Tools by Domain\n')).toBe(true);
    const present = AI_TOOL_DOMAINS.filter((d) => listToolIndex(names).some((e) => e.domain === d));
    const lines = alwaysOn.split('\n').filter((line) => line.startsWith('- **'));
    expect(lines).toEqual(present.map((d) => `- **${AI_TOOL_DOMAIN_LABELS[d]}**: ${DOMAIN_VOCABULARY[d]}`));
    expect(Object.keys(DOMAIN_VOCABULARY).sort()).toEqual([...AI_TOOL_DOMAINS].sort());
    expect(DOMAIN_VOCABULARY.devices).toContain('saved filters');
    expect(DOMAIN_VOCABULARY.admin).not.toContain('saved filters');
    expect(alwaysOn).toMatch(/ToolSearch/);
    expect(alwaysOn).toMatch(/select:/);
  });

  it('keeps CVE vocabulary and the domain notes always-on (#2605)', () => {
    expect(alwaysOn).toMatch(/CVE/);
    expect(alwaysOn).toMatch(/vulnerabilit/i);
    expect(alwaysOn).toContain(DOMAIN_NOTES.patching);
    expect(alwaysOn).toContain(DOMAIN_NOTES.scripts);
    // Notes keep the "drop sentences naming absent tools" rule.
    const restricted = renderAlwaysOnIndex(['manage_policy_feature_link', 'manage_patches']);
    expect(restricted).toContain('no vulnerabilities');
    expect(restricted).not.toContain('featurePolicyId');
    expect(restricted).not.toContain('**Scripts & automation**');
  });

  it('a per-domain block is the legacy line alone: no heading, no note, empty for an absent domain', () => {
    const block = renderDomainBlock('patching', names);
    expect(block.startsWith('- **Patching & software**: ')).toBe(true);
    expect(block).not.toContain('\n');
    expect(renderDomainBlock('patching', ['query_devices'])).toBe('');
    expect(renderDomainBlock('devices', ['system_cleanup'])).toBe('- **Devices**: system_cleanup (list/run/status/cancel)');
  });

  it('the page-context domains are closed, at most two per page, and pin the chosen rows', () => {
    expect(Object.fromEntries(Object.entries(PAGE_FIXTURES).map(([type, ctx]) => [type, pageContextToolDomains(ctx)]))).toEqual({
      device: ['devices', 'scripts'],
      alert: ['monitoring', 'devices'],
      dashboard: [],
      custom: [],
      topology: [],
    });
    for (const ctx of [...Object.values(PAGE_FIXTURES), ...RECORD_PAGES]) expect(pageContextToolDomains(ctx).length).toBeLessThanOrEqual(2);
  });

  it.each(RECORD_PAGES)('record domains follow the kind: $kind', (ctx) => {
    const expected = { ticket: ['tickets'], quote: ['billing'], invoice: ['billing'], contract: ['billing'], organization: ['accounts'], site: ['accounts'] } as const;
    const domains = expected[ctx.kind];
    expect(pageContextToolDomains(ctx)).toEqual(domains);
    expect(pageContextToolDomains({ ...ctx, label: 'backup monitoring admin', orgId: undefined })).toEqual(domains);
    expect(renderPageContextToolBlocks(ctx, names)).toBe(['### Tools for this page', ...domains.map((domain) => renderDomainBlock(domain, names))].join('\n'));
  });

  it.each(['constructor', 'not_a_kind'])('unknown record kind %s expands no domain', (kind) => {
    expect(pageContextToolDomains({ type: 'record', kind } as never)).toEqual([]);
  });

  it('renders a page\'s domain blocks under one heading, and nothing for a page with no domains', () => {
    const device = renderPageContextToolBlocks(PAGE_FIXTURES.device, names);
    expect(device).toBe(['### Tools for this page', renderDomainBlock('devices', names), renderDomainBlock('scripts', names)].join('\n'));
    expect(renderPageContextToolBlocks(PAGE_FIXTURES.dashboard, names)).toBe('');
    expect(renderPageContextToolBlocks(PAGE_FIXTURES.topology, names)).toBe('');
    // A page domain with no declared tools is skipped, not rendered empty.
    expect(renderPageContextToolBlocks(PAGE_FIXTURES.device, ['run_script'])).toBe(['### Tools for this page', renderDomainBlock('scripts', ['run_script'])].join('\n'));
    expect(renderPageContextToolBlocks(PAGE_FIXTURES.device, ['query_devices'])).toBe('');
  });

  it.each([
    [undefined, 'lazy'], ['', 'lazy'], ['lazy', 'lazy'], ['full', 'full'], [' FULL ', 'full'], ['off', 'lazy'],
  ] as const)('AI_TOOL_INDEX=%j resolves to %s', (value, mode) => {
    expect(resolveToolIndexMode(value === undefined ? {} : { AI_TOOL_INDEX: value })).toBe(mode);
  });
});

// #12427: the external MCP server's progressive-mode index shares the
// vocabulary and notes but has its own bound (the chat index is pinned above).
describe('renderMcpDomainIndex (#12427)', () => {
  const everything = new Set(getAllRegisteredToolNamesIncludingHidden());
  const MCP_INDEX_BUDGET_BYTES = 2560;

  it('one label + vocabulary line per requested domain, in domain order, no tool lists and no ToolSearch guidance', () => {
    const text = renderMcpDomainIndex(['devices', 'core'], everything);
    const lines = text.split('\n').filter((l) => l.startsWith('- **'));
    expect(lines).toEqual([
      `- **${AI_TOOL_DOMAIN_LABELS.core}**: ${DOMAIN_VOCABULARY.core}`,
      `- **${AI_TOOL_DOMAIN_LABELS.devices}**: ${DOMAIN_VOCABULARY.devices}`,
    ]);
    expect(text).not.toMatch(/ToolSearch|## /);
  });

  it('bound: every domain, every tool listable, every flag on → ≤ 2560 bytes', () => {
    stubAllFlagsOn();
    try {
      expect(bytes(renderMcpDomainIndex([...AI_TOOL_DOMAINS], new Set(getAllRegisteredToolNamesIncludingHidden())))).toBeLessThanOrEqual(MCP_INDEX_BUDGET_BYTES);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('B1-MCP: a tool joining a domain the caller already has changes the index by 0 bytes', () => {
    const before = renderMcpDomainIndex(['patching', 'scripts'], everything);
    expect(renderMcpDomainIndex(['patching', 'scripts'], new Set([...everything, 'manage_fixture_widgets']))).toBe(before);
  });

  it('a note sentence naming an unlistable tool is dropped, through the shared renderDomainNote', () => {
    const only = new Set(['manage_patches']);
    const text = renderMcpDomainIndex(['patching'], only);
    expect(text).toContain(renderDomainNote('patching', only));
    expect(text).not.toMatch(/get_security_posture|manage_update_rings|manage_policy_feature_link/);
    expect(renderMcpDomainIndex(['patching'], everything)).toContain('manage_update_rings');
  });
});
