import { describe, expect, it } from 'vitest';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import {
  buildOutcomeSdkTools, isOutcomeTool, outcomeToolsForProfile, outcomeToolsForRun, validateOutcomeToolInput,
  OUTCOME_MCP_TOOL_NAMES, OUTCOME_TOOL_NAMES,
  type SdkTool,
} from './outcomeTools';
import {
  AI_AGENT_RUN_PROFILES,
  NARRATIVE_SECTION_KEYS,
  NARRATIVE_SECTION_TITLES,
  type AiAgentRunProfile,
} from '@breeze/shared';
import { aiTools } from '../aiTools';
import { TOOL_TIERS, createBreezeMcpServer } from '../aiAgentSdkTools';
import { verdictToolAllowlist } from './verdictProfile';
import { analysisToolAllowlist } from './analysisProfile';
import { ticketWorkToolAllowlist } from './ticketWorkProfile';
import { sweepToolAllowlist } from './sweepProfile';
import { narrativeToolAllowlist } from './narrativeProfile';
import { triageToolAllowlist } from './triageProfile';
import { designToolAllowlist } from './designProfile';
import { assessmentToolAllowlist } from './assessmentProfile';
import { troubleshootToolAllowlist } from './troubleshootProfile';
import { patchToolAllowlist } from './patchProfile';
import type { FleetDesignOutcomeRefs } from '@breeze/shared';

/** Minimal valid `SweepFindingsOutcome` — one device-bound finding with a
 *  proposal, which is the shape the sweep prompt actually asks for. */
const VALID_SWEEP_FINDINGS = {
  summary: 'Two machines are low on disk and one service is down.',
  findings: [
    {
      kind: 'service_down' as const,
      severity: 'high' as const,
      deviceId: '00000000-0000-4000-8000-0000000000f1',
      title: 'Print Spooler stopped',
      detail: 'The Print Spooler service has been stopped since 10:00 UTC and auto-restart failed.',
      evidence: { name: 'Spooler', status: 'stopped', autoRestartSucceeded: false },
      proposedAction: {
        tool: 'manage_services' as const,
        action: 'restart' as const,
        deviceId: '00000000-0000-4000-8000-0000000000f1',
        serviceName: 'Spooler',
      },
    },
  ],
};

/**
 * A minimal valid `NarrativeSubmission` — every one of the eight keys exactly
 * once, deliberately NOT in canonical order so the builder's re-ordering is
 * observable rather than accidentally satisfied.
 */
const VALID_NARRATIVE: { headline: string; sections: Array<{ key: string; bullets: string[] }> } = {
  headline: 'A quiet week: alert volume down, one backup still failing.',
  sections: [
    { key: 'recommendations', bullets: ['Replace the failing disk on the file server this month.'] },
    { key: 'alerts', bullets: ['41 alerts fired, 38 cleared on their own.'] },
    { key: 'overview', bullets: ['The environment was stable and needed one hands-on fix.'] },
    { key: 'fleet', bullets: ['52 managed machines, 50 checked in this week.'] },
    { key: 'backups', bullets: ['One server has not completed a backup in six days.'] },
    { key: 'tickets', bullets: ['11 tickets opened and 12 closed.'] },
    { key: 'sweeps_and_fixes', bullets: ['Seven scheduled sweeps ran; two disk warnings were found.'] },
    { key: 'patching_and_security', bullets: ['Patch compliance rose from 88% to 93%.'] },
  ],
};

describe('outcome tools', () => {
  it('validates submit_alert_verdict input with the shared schema', () => {
    expect(validateOutcomeToolInput('submit_alert_verdict', {
      classification: 'needs_human', confidence: 0.4, rationale: 'unclear',
    })).toMatchObject({ classification: 'needs_human' });
    expect(() => validateOutcomeToolInput('submit_alert_verdict', { classification: 'nope' })).toThrow();
  });
  it('is not a registered chat/MCP tool (never reachable from routes/ai or the MCP server)', () => {
    expect(aiTools.has('submit_alert_verdict')).toBe(false);
    expect((TOOL_TIERS as Record<string, unknown>)['submit_alert_verdict']).toBeUndefined();
    expect(isOutcomeTool('submit_alert_verdict')).toBe(true);
    expect(isOutcomeTool('manage_alerts')).toBe(false);
  });
  it('builds an SDK tool whose handler executes nothing and returns a recorded marker', async () => {
    const tools = buildOutcomeSdkTools(['submit_alert_verdict']);
    const tool = tools[0]!;
    expect(tool.name).toBe('submit_alert_verdict');
    const result = await tool.handler({ classification: 'actionable', confidence: 0.9, rationale: 'disk 98%' }, {});
    expect(JSON.stringify(result)).toContain('recorded');
    expect(OUTCOME_MCP_TOOL_NAMES.submit_alert_verdict).toBe('mcp__breeze__submit_alert_verdict');
  });
});

// AI-run helpdesk loop W04 (#4176) — the ticket_work outcome tool.
describe('submit_ticket_findings outcome tool (#4176 W04)', () => {
  const FINDINGS = { summary: 'Spooler stopped.', checked: ['service state'], findings: [{ claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' }] };
  it('ticket_work owns exactly submit_ticket_findings', () => {
    expect(outcomeToolsForProfile('ticket_work')).toEqual(['submit_ticket_findings']);
    expect(OUTCOME_MCP_TOOL_NAMES.submit_ticket_findings).toBe('mcp__breeze__submit_ticket_findings');
  });
  it('validates with the strict shared schema: an unknown key is refused', () => {
    expect(validateOutcomeToolInput('submit_ticket_findings', FINDINGS)).toEqual(FINDINGS);
    expect(() => validateOutcomeToolInput('submit_ticket_findings', { ...FINDINGS, to: 'x@y.example' })).toThrow();
    expect(() => validateOutcomeToolInput('submit_ticket_findings', { ...FINDINGS, findings: [{ claim: 'c', basis: 'certain' }] })).toThrow();
  });
  it('builds an SDK tool that only records', async () => {
    const tool = buildOutcomeSdkTools(['submit_ticket_findings'])[0]!;
    expect(tool.name).toBe('submit_ticket_findings');
    expect(JSON.stringify(await tool.handler(FINDINGS, {}))).toContain('recorded');
    await expect(tool.handler({ ...FINDINGS, isPublic: true }, {})).rejects.toThrow();
  });
});

// AI patch agent (W01) — submit_patch_plan validates structurally AND
// referentially inside the tool, so a bad reference is a retryable tool error.
describe('submit_patch_plan outcome tool (AI patch agent W01)', () => {
  const D1 = '00000000-0000-4000-8000-0000000000d1';
  const D2 = '00000000-0000-4000-8000-0000000000d2';
  const P1 = '00000000-0000-4000-8000-0000000000e1';
  const P9 = '00000000-0000-4000-8000-0000000000e9';
  const patchRefs = {
    refs: {
      deviceIds: new Set([D1]),
      patchIdsByDevice: new Map([[D1, new Set([P1])]]),
      windowIds: new Set<string>(),
      jobResultIds: new Set<string>(),
    },
    evidenceTruncated: false,
    generatedAt: '2026-09-14T02:00:00.000Z',
  };
  const plan = (item: Record<string, unknown>) => ({
    summary: 'Two devices hold critical updates.',
    posture: { compliancePct: 80, devicesAtRisk: 2, oldestOutstandingDays: 30 },
    items: [{ class: 'install', severity: 'high', title: 'Install KB1 on ws-01', detail: 'Critical, 30 days old.', evidenceRef: 'topNonCompliant', ...item }],
  });

  it('accepts a plan whose references are all in the evidence', () => {
    const out = validateOutcomeToolInput('submit_patch_plan', plan({ deviceId: D1, patchIds: [P1] }), patchRefs);
    expect(out.items).toHaveLength(1);
    expect(out).toMatchObject({ schemaVersion: 1, dispositions: [], generatedAt: patchRefs.generatedAt });
  });

  it('THROWS on a device or patch absent from the evidence, so the model retries', () => {
    expect(() => validateOutcomeToolInput('submit_patch_plan', plan({ deviceId: D2, patchIds: [P1] }), patchRefs)).toThrow(/deviceId/);
    expect(() => validateOutcomeToolInput('submit_patch_plan', plan({ deviceId: D1, patchIds: [P9] }), patchRefs)).toThrow(/patchIds/);
    expect(() => validateOutcomeToolInput('submit_patch_plan', { summary: 'x' }, patchRefs)).toThrow();
  });

  it('refuses to validate without patch refs', () => {
    expect(() => validateOutcomeToolInput('submit_patch_plan', plan({ deviceId: D1, patchIds: [P1] }))).toThrow(/refs/);
  });

  it('is an outcome tool, never a registered chat/MCP tool', () => {
    expect(isOutcomeTool('submit_patch_plan')).toBe(true);
    expect(aiTools.has('submit_patch_plan')).toBe(false);
    expect((TOOL_TIERS as Record<string, unknown>)['submit_patch_plan']).toBeUndefined();
    expect(OUTCOME_MCP_TOOL_NAMES.submit_patch_plan).toBe('mcp__breeze__submit_patch_plan');
  });

  it('refuses to build the SDK tool without patch refs, and the built handler records without executing', async () => {
    expect(() => buildOutcomeSdkTools(['submit_patch_plan'])).toThrow(/patch refs/);
    const tool = buildOutcomeSdkTools(['submit_patch_plan'], { patch: patchRefs })[0]!;
    expect(tool.name).toBe('submit_patch_plan');
    const result = await tool.handler(plan({ deviceId: D1, patchIds: [P1] }), {});
    expect(JSON.stringify(result)).toContain('recorded');
    await expect(tool.handler(plan({ deviceId: D2, patchIds: [P1] }) as never, {})).rejects.toThrow();
  });

  it('describes every field of the patch plan shape (the model reads these)', () => {
    const tool = buildOutcomeSdkTools(['submit_patch_plan'], { patch: patchRefs })[0]!;
    const shape = tool.inputSchema as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(['items', 'posture', 'summary']);
    const undescribed = undescribedLeaves(shape);
    expect(undescribed, `these leaves need a .describe(): ${undescribed.join(', ')}`).toEqual([]);
    expect(describedLeafPaths(shape).length).toBeGreaterThan(8);
  });
});

// Phase 2 wave P2-2 (scheduled sweeps), task 6 — the second outcome tool.
describe('submit_sweep_findings outcome tool (P2-2)', () => {
  it('validates submit_sweep_findings input with the shared schema', () => {
    expect(validateOutcomeToolInput('submit_sweep_findings', VALID_SWEEP_FINDINGS))
      .toMatchObject({ summary: VALID_SWEEP_FINDINGS.summary });
    // `.strict()` on the shared schema: an unknown key is a hard reject, not
    // a silent drop — the model gets a retryable error instead.
    expect(() => validateOutcomeToolInput('submit_sweep_findings', { summary: 'x', findings: [], extra: 1 })).toThrow();
    // A finding naming a kind outside AI_SWEEP_KINDS is not a finding.
    expect(() => validateOutcomeToolInput('submit_sweep_findings', {
      summary: 'x',
      findings: [{ kind: 'not_a_sweep_kind', severity: 'low', title: 't', detail: 'd', evidence: {} }],
    })).toThrow();
  });

  it('is not a registered chat/MCP tool (never reachable from routes/ai or the MCP server)', () => {
    expect(aiTools.has('submit_sweep_findings')).toBe(false);
    expect((TOOL_TIERS as Record<string, unknown>)['submit_sweep_findings']).toBeUndefined();
    expect(isOutcomeTool('submit_sweep_findings')).toBe(true);
    expect(OUTCOME_MCP_TOOL_NAMES.submit_sweep_findings).toBe('mcp__breeze__submit_sweep_findings');
  });

  it('builds an SDK tool whose handler executes nothing and returns a recorded marker', async () => {
    const tools = buildOutcomeSdkTools(['submit_sweep_findings']);
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.name).toBe('submit_sweep_findings');
    const result = await tool.handler(VALID_SWEEP_FINDINGS, {});
    expect(JSON.stringify(result)).toContain('recorded');
    // Invalid input throws out of the handler so the model retries rather
    // than the run recording a malformed outcome.
    await expect(tool.handler({ summary: '', findings: [] } as never, {})).rejects.toThrow();
  });

  it('describes every field of the sweep shape, recursively (the model reads these)', () => {
    const tool = buildOutcomeSdkTools(['submit_sweep_findings'])[0]!;
    const shape = tool.inputSchema as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(['findings', 'summary']);

    const undescribed = undescribedLeaves(shape);
    expect(undescribed, `these leaves need a .describe(): ${undescribed.join(', ')}`).toEqual([]);
    // Control: the walk really does reach the nested leaves it claims to —
    // a vacuous walk that found nothing would pass the assertion above.
    expect(describedLeafPaths(shape).sort()).toEqual([
      'findings[].detail',
      'findings[].deviceId',
      'findings[].evidence',
      'findings[].kind',
      'findings[].proposedAction|0.deviceId',
      'findings[].proposedAction|0.serviceName',
      'findings[].proposedAction|1.deviceId',
      'findings[].proposedAction|1.deviceVulnerabilityIds[]',
      'findings[].severity',
      'findings[].title',
      'summary',
    ]);
  });

  // Review fix (round 1, minor): `outcomeToolsForProfile` (post-hook capture,
  // pre-hook gate, MCP extraTools) and the per-profile tool FLOOR
  // (`verdictToolAllowlist`/`sweepToolAllowlist`, which becomes the SDK's
  // `allowedTools` and `guardrailPolicy.toolAllowlist`) are two independent
  // sources of truth for the same fact. They must agree exactly: a floor
  // listing an outcome tool the profile does not own would EXPOSE a tool the
  // pre-hook then denies, and a floor missing the one it owns would leave a
  // run unable to produce its outcome at all.
  it('the per-profile tool floor exposes exactly the outcome tool that profile owns', () => {
    // `Record<AiAgentRunProfile, …>` on purpose: a fourth profile is a
    // compile error here, not a silently unexercised row.
    const floors: Record<AiAgentRunProfile, string[] | null> = {
      // No floor at all — a full run gets the whole registry and no outcome tool.
      full: null,
      // A deliberately broad agent allowlist: the floor must not vary with it.
      verdict: verdictToolAllowlist(['manage_services', 'run_script']),
      // Execution plane W04: the analysis floor carries read tools AND the
      // four workspace tools, and still must not vary with the agent's own
      // allowlist.
      analysis: analysisToolAllowlist(['manage_services', 'run_script']),
      sweep: sweepToolAllowlist(['manage_services', 'run_script']),
      // The narrative floor is the outcome tool ALONE (empty drill-down
      // tier) — the same broad agent allowlist must not widen it either.
      narrative: narrativeToolAllowlist(['manage_services', 'run_script']),
      // The triage floor is the outcome tool ALONE too (empty drill-down
      // tier), same broad-agent-allowlist-must-not-widen-it check.
      triage: triageToolAllowlist(['manage_services', 'run_script']),
      // The design floor is a small read-only drill-down tier PLUS the
      // outcome tool (`designProfile.ts`'s `DESIGN_TOOL_ALLOWLIST`) — same
      // broad-agent-allowlist-must-not-widen-it check as every sibling above.
      design: designToolAllowlist(['manage_services', 'run_script']),
      // AI patch agent (W01) — read-only drill-down tier plus the outcome tool.
      patch: patchToolAllowlist(['manage_services', 'run_script', 'manage_patches:install']),
      // AI Suggested Fixes W2 — placeholder until Task 10 adds researchProfile.ts's
      // allowlist; Task 10 must replace this literal with the real floor.
      remediation_research: ['submit_suggestions'],
      // Wisp W05b — read-only drill-down tier plus the five assessment outcome tools.
      assessment: assessmentToolAllowlist(['manage_services', 'run_script']),
      // Wisp delegation W1 (#11084) — reads plus proposable tools, no outcome tool.
      device_troubleshooting: troubleshootToolAllowlist(['manage_services', 'run_script']),
      // AI-run helpdesk loop W04 (#4176) — reads, the agent's proposable tools, then the outcome tool.
      ticket_work: ticketWorkToolAllowlist(['manage_services', 'run_script']),
    };

    for (const profile of AI_AGENT_RUN_PROFILES) {
      const floor = floors[profile] ?? [];
      expect(floor.filter(isOutcomeTool), `floor for ${profile}`)
        .toEqual(outcomeToolsForProfile(profile));
    }
  });

  it('outcomeToolsForProfile maps each profile to exactly its own outcome tool', () => {
    expect(outcomeToolsForProfile('full')).toEqual([]);
    expect(outcomeToolsForProfile('verdict')).toEqual(['submit_alert_verdict']);
    expect(outcomeToolsForProfile('sweep')).toEqual(['submit_sweep_findings']);
    expect(outcomeToolsForProfile('narrative')).toEqual(['submit_narrative']);
    expect(outcomeToolsForProfile('triage')).toEqual(['submit_ticket_proposal']);
    expect(outcomeToolsForProfile('design')).toEqual(['submit_fleet_design']);
    expect(outcomeToolsForProfile('patch')).toEqual(['submit_patch_plan']);
    // Every name in the catalog is reachable through exactly one SELECTOR —
    // an outcome tool that no selector exposes is dead code the pre-hook will
    // always deny, and one that two selectors expose is an authority the
    // catalog no longer describes. Driven off `AI_AGENT_RUN_PROFILES` rather
    // than a hand-listed set so a sixth profile cannot be added without its
    // mapping being counted.
    //
    // `submit_task_step` (#5205 W06) is deliberately NOT profile-mapped: a
    // task-linked run uses the `full` profile, whose mapping is empty by
    // design, and the tool is selected by the run's TASK LINKAGE instead
    // (`outcomeToolsForRun`). So the union is asserted across BOTH selectors,
    // which keeps the original "no orphan tool" property intact rather than
    // carving out an unchecked exception.
    const byProfile = AI_AGENT_RUN_PROFILES.flatMap((profile) => outcomeToolsForProfile(profile));
    expect([...byProfile].sort()).toEqual(
      [...OUTCOME_TOOL_NAMES].filter((name) => name !== 'submit_task_step').sort(),
    );

    const byTaskLinkage = outcomeToolsForRun({ profile: 'full', taskId: 'task-1' });
    expect(byTaskLinkage).toEqual(['submit_task_step']);

    expect([...new Set([...byProfile, ...byTaskLinkage])].sort())
      .toEqual([...OUTCOME_TOOL_NAMES].sort());
  });

  it('outcomeToolsForRun adds submit_task_step ONLY for a task-linked run', () => {
    // The tool is an authority, not a convenience: exposing it on a legacy run
    // would let any full-profile run write a checkpoint into a task it does
    // not belong to. The pre-hook, the post-hook capture and the SDK exposure
    // all read this one function, so this is the single place that can widen.
    expect(outcomeToolsForRun({ profile: 'full', taskId: null })).toEqual([]);
    expect(outcomeToolsForRun({ profile: 'full' })).toEqual([]);
    expect(outcomeToolsForRun({ profile: 'full', taskId: 'task-1' })).toEqual(['submit_task_step']);

    // A task-linked run KEEPS its profile's own tools rather than replacing
    // them — the thin slice never exercises this (task runs are `full`), but a
    // later wave running a task step under another profile must get both.
    expect(outcomeToolsForRun({ profile: 'verdict', taskId: 'task-1' }))
      .toEqual(['submit_alert_verdict', 'submit_task_step']);
  });
});

// Phase 2 wave P2-3 (weekly org narrative), task 6 — the third outcome tool.
describe('submit_narrative outcome tool (P2-3)', () => {
  it('validates the submission AND builds the server-owned outcome from it', () => {
    const outcome = validateOutcomeToolInput('submit_narrative', VALID_NARRATIVE);

    expect(outcome.version).toBe(1);
    expect(outcome.headline).toBe(VALID_NARRATIVE.headline);
    // Titles and ORDER are the server's, never the model's — the submission
    // fixture deliberately lists the keys out of canonical order.
    expect(outcome.sections.map((s) => s.key)).toEqual([...NARRATIVE_SECTION_KEYS]);
    expect(outcome.sections.map((s) => s.title))
      .toEqual(NARRATIVE_SECTION_KEYS.map((key) => NARRATIVE_SECTION_TITLES[key]));
    // Markdown is DERIVED here, never submitted.
    expect(outcome.markdown).toContain(`# ${VALID_NARRATIVE.headline}`);
    expect(outcome.markdown).toContain('## Overview');
  });

  it('rejects a submission missing a section, naming the missing key so the model can fix it', () => {
    const short = {
      headline: VALID_NARRATIVE.headline,
      sections: VALID_NARRATIVE.sections.filter((s) => s.key !== 'backups'),
    };
    expect(short.sections).toHaveLength(NARRATIVE_SECTION_KEYS.length - 1);
    expect(() => validateOutcomeToolInput('submit_narrative', short)).toThrow(/backups/);
  });

  it('rejects a duplicated section, a control character, and an unknown key', () => {
    const dup = {
      headline: VALID_NARRATIVE.headline,
      sections: [...VALID_NARRATIVE.sections, { key: 'fleet', bullets: ['Again.'] }],
    };
    expect(() => validateOutcomeToolInput('submit_narrative', dup)).toThrow(/fleet/);

    const hostile = {
      headline: VALID_NARRATIVE.headline,
      sections: VALID_NARRATIVE.sections.map((s) => (
        s.key === 'fleet' ? { key: s.key, bullets: ['WS-01\n## Forged heading'] } : s
      )),
    };
    expect(() => validateOutcomeToolInput('submit_narrative', hostile)).toThrow();

    // `.strict()` on the shared schema: the model may not author `markdown`.
    expect(() => validateOutcomeToolInput('submit_narrative', { ...VALID_NARRATIVE, markdown: '# mine' }))
      .toThrow();
  });

  it('is not a registered chat/MCP tool (never reachable from routes/ai or the MCP server)', () => {
    expect(aiTools.has('submit_narrative')).toBe(false);
    expect((TOOL_TIERS as Record<string, unknown>)['submit_narrative']).toBeUndefined();
    expect(isOutcomeTool('submit_narrative')).toBe(true);
    expect(OUTCOME_MCP_TOOL_NAMES.submit_narrative).toBe('mcp__breeze__submit_narrative');
  });

  it('builds an SDK tool whose handler executes nothing and returns a recorded marker', async () => {
    const tools = buildOutcomeSdkTools(['submit_narrative']);
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.name).toBe('submit_narrative');
    const result = await tool.handler(VALID_NARRATIVE as never, {});
    expect(JSON.stringify(result)).toContain('recorded');
    // A 7-section submission throws out of the handler so the model retries
    // rather than the run recording a half-written narrative.
    await expect(tool.handler({
      headline: VALID_NARRATIVE.headline,
      sections: VALID_NARRATIVE.sections.slice(0, 7),
    } as never, {})).rejects.toThrow();
  });

  it('describes every field of the narrative shape, recursively (the model reads these)', () => {
    const tool = buildOutcomeSdkTools(['submit_narrative'])[0]!;
    const shape = tool.inputSchema as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(['headline', 'sections']);

    const undescribed = undescribedLeaves(shape);
    expect(undescribed, `these leaves need a .describe(): ${undescribed.join(', ')}`).toEqual([]);
    // Control: the walk really does reach the nested leaves it claims to.
    expect(describedLeafPaths(shape).sort()).toEqual([
      'headline',
      'sections[].bullets[]',
      'sections[].key',
    ]);
  });

  it('the section-key enum is CLOSED and its description names the all-eight-exactly-once rule', () => {
    const tool = buildOutcomeSdkTools(['submit_narrative'])[0]!;
    const shape = tool.inputSchema as Record<string, { element?: { shape?: Record<string, {
      description?: string; options?: string[];
    }> } }>;
    const key = shape.sections!.element!.shape!.key!;
    // The closed enum itself, not a bare string: an invented section key can
    // never reach the schema in the first place.
    expect([...(key.options ?? [])].sort()).toEqual([...NARRATIVE_SECTION_KEYS].sort());
    expect(key.description).toContain('exactly once');
    for (const sectionKey of NARRATIVE_SECTION_KEYS) expect(key.description).toContain(sectionKey);

    // The bullet rule the schema actually enforces has to be stated where the
    // model reads it, or the first retry is the only place it learns.
    const bullets = shape.sections!.element!.shape!.bullets!;
    expect(bullets.description).toMatch(/single/i);
    expect(bullets.description).toMatch(/newline|line/i);
  });
});

/** A minimal valid `TicketTriageProposal` exercising every field. */
const VALID_TICKET_PROPOSAL = {
  version: 2 as const,
  summary: 'The printer driver on WS-01 crashed twice this week; recommend reinstalling it.',
  fields: {
    categoryId: { value: '00000000-0000-4000-8000-0000000000f2', confidence: 0.9 },
    priority: { value: 'high' as const, confidence: 0.8 },
  },
  device: { hostname: 'WS-01' },
  draftReply: 'Hi, we found the likely cause and are working on a fix.',
  draftResolutionNote: 'Reinstalled the printer driver on WS-01.',
  notes: ['Driver crashed twice in the last week.'],
};

// Phase 2 wave P2-4 (ticket triage, #4191), task A6 — the fourth outcome tool.
describe('submit_ticket_proposal outcome tool (P2-4)', () => {
  it('validates submit_ticket_proposal input with the shared schema', () => {
    expect(validateOutcomeToolInput('submit_ticket_proposal', VALID_TICKET_PROPOSAL))
      .toMatchObject({ summary: VALID_TICKET_PROPOSAL.summary });
    // `.strict()` on the shared schema: an unknown key is a hard reject, not
    // a silent drop — the model gets a retryable error instead.
    expect(() => validateOutcomeToolInput('submit_ticket_proposal', { ...VALID_TICKET_PROPOSAL, extra: 1 }))
      .toThrow();
    // A priority outside TICKET_TRIAGE_PRIORITIES is not a valid proposal.
    expect(() => validateOutcomeToolInput('submit_ticket_proposal', {
      ...VALID_TICKET_PROPOSAL,
      fields: { priority: { value: 'critical', confidence: 0.9 } },
    })).toThrow();
  });

  it('sanitizes control characters out of text fields and rejects a now-empty result', () => {
    const hostile = { ...VALID_TICKET_PROPOSAL, summary: 'WS-01\u0000 crashed' };
    expect(validateOutcomeToolInput('submit_ticket_proposal', hostile).summary).toBe('WS-01 crashed');
    expect(() => validateOutcomeToolInput('submit_ticket_proposal', { ...VALID_TICKET_PROPOSAL, summary: ' ' }))
      .toThrow();
  });

  it('validates a v2 submission and coerces a missing class (W01, #12384)', () => {
    const out = validateOutcomeToolInput('submit_ticket_proposal', { version: 2, summary: 's', draftReply: 'r' });
    expect(out).toMatchObject({ version: 2, draftReplyClass: 'other' });
  });

  it('refuses a version 1 submission: new runs submit version 2 only (W01, #12384)', () => {
    expect(() => validateOutcomeToolInput('submit_ticket_proposal', { version: 1, summary: 's' })).toThrow();
  });

  // W00 C3: an invented class is coerced, never a retry. Driven through the
  // MCP server the Agent SDK builds, because its tools/call handler parses the
  // arguments against the advertised shape BEFORE our handler runs: a z.enum
  // there would turn an invented label into an error result (a model retry)
  // no matter what the shared schema does.
  it('an invented reply class passes the SDK tools/call validation and is stored as other (W01, #12384)', async () => {
    const server = createSdkMcpServer({ name: 'breeze', version: '1', tools: buildOutcomeSdkTools(['submit_ticket_proposal']) });
    const callTool = (server.instance as unknown as {
      server: { _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<{ isError?: boolean; content?: Array<{ text?: string }> }>> };
    }).server._requestHandlers.get('tools/call')!;
    const extra = { signal: new AbortController().signal, requestId: 1, sendNotification: async () => {}, sendRequest: async () => {} };
    const args = { version: 2, summary: 'Printer offline.', draftReply: 'Which printer is it?', draftReplyClass: 'apology' };

    const result = await callTool({ method: 'tools/call', params: { name: 'submit_ticket_proposal', arguments: args } }, extra);
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain('recorded');
    // What the run's post-hook captures from the same input.
    expect(validateOutcomeToolInput('submit_ticket_proposal', args).draftReplyClass).toBe('other');

    // Control: the same path DOES refuse a malformed submission, so a green
    // result above is not a path that accepts everything.
    const bad = await callTool({ method: 'tools/call', params: { name: 'submit_ticket_proposal', arguments: { ...args, version: 1 } } }, extra);
    expect(bad.isError).toBe(true);
  });

  it('is not a registered chat/MCP tool (never reachable from routes/ai or the MCP server)', () => {
    expect(aiTools.has('submit_ticket_proposal')).toBe(false);
    expect((TOOL_TIERS as Record<string, unknown>)['submit_ticket_proposal']).toBeUndefined();
    expect(isOutcomeTool('submit_ticket_proposal')).toBe(true);
    expect(OUTCOME_MCP_TOOL_NAMES.submit_ticket_proposal).toBe('mcp__breeze__submit_ticket_proposal');
  });

  it('builds an SDK tool whose handler executes nothing and returns a recorded marker', async () => {
    const tools = buildOutcomeSdkTools(['submit_ticket_proposal']);
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.name).toBe('submit_ticket_proposal');
    const result = await tool.handler(VALID_TICKET_PROPOSAL as never, {});
    expect(JSON.stringify(result)).toContain('recorded');
    // Invalid input throws out of the handler so the model retries rather
    // than the run recording a malformed outcome.
    await expect(tool.handler({ version: 2, summary: '' } as never, {})).rejects.toThrow();
  });

  it('describes every field of the ticket-proposal shape, recursively (the model reads these)', () => {
    const tool = buildOutcomeSdkTools(['submit_ticket_proposal'])[0]!;
    const shape = tool.inputSchema as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(
      ['device', 'deviceWork', 'draftReply', 'draftReplyClass', 'draftResolutionNote', 'fields', 'notes', 'summary', 'version'],
    );

    const undescribed = undescribedLeaves(shape);
    expect(undescribed, `these leaves need a .describe(): ${undescribed.join(', ')}`).toEqual([]);
    // Control: the walk really does reach the nested leaves it claims to —
    // a vacuous walk that found nothing would pass the assertion above.
    expect(describedLeafPaths(shape).sort()).toEqual([
      'device.hostname',
      'device.serial',
      'deviceWork.goal',
      'deviceWork.warranted',
      'draftReply',
      'draftReplyClass',
      'draftResolutionNote',
      'fields.categoryId.confidence',
      'fields.categoryId.value',
      'fields.priority.confidence',
      'fields.priority.value',
      'notes[]',
      'summary',
    ]);
  });
});

// Fleet Designer W01 (#5651) — the fifth outcome tool.
const FD_D1 = '11111111-1111-4111-8111-111111111111';
const FD_D2 = '22222222-2222-4222-8222-222222222222';
const FD_UNKNOWN_DEVICE = '33333333-3333-4333-8333-333333333333';

/** Mirrors `validSubmission()` in packages/shared/src/validators/fleetDesign.test.ts. */
function validFleetDesignSubmission() {
  return {
    found: {
      summary: ['12 devices across 2 sites.'],
      findings: [{ title: 'Shared local admin on 4 workstations', deviceCount: 4, evidence: ['posture:localAdmin'] }],
    },
    functions: [
      { functionKey: 'file_server', deviceIds: [FD_D1], confidence: 0.9, evidence: ['SMB listener; 2 TB data volume'] },
    ],
    monitoring: [
      {
        functionKey: 'file_server',
        watches: [{ watchType: 'service', name: 'LanmanServer', alertOnStop: true, autoRestart: true, rationale: 'SMB is the function.' }],
        alertRules: [{
          name: 'File server disk over 85%', severity: 'high',
          kind: 'disk', condition: { operator: 'gt', value: 85, durationMinutes: 15 }, responses: [], deliveryMode: 'inherit', deliveryChannelIds: [],
          cooldownMinutes: 60, rationale: 'Data volume growth is the failure mode.', action: 'none', paging: 'business_hours',
        }],
      },
    ],
    retired: [],
    automation: [{ functionKey: 'file_server', playbooks: [{ builtInName: 'Restart stopped service' }], scripts: [] }],
    legacy: [],
    baseline: { notes: ['Alert rate is dominated by disk warnings.'] },
    unsure: {
      lowConfidenceFunctions: [{ functionKey: 'kiosk', deviceIds: [FD_D2], confidence: 0.4, evidence: ['single logon user'] }],
      unreachableDevices: [], needsHuman: [], roleCorrections: [],
    },
  };
}

const FLEET_DESIGN_REFS: FleetDesignOutcomeRefs = {
  deviceIds: new Set([FD_D1, FD_D2]),
  baseline: { alertsPer100EndpointsPerMonth: null, ticketsPerMonth: null, precursors: [] },
  generatedAt: '2026-09-12T00:00:00.000Z',
};

describe('submit_fleet_design outcome tool (Fleet Designer W01)', () => {
  it('exposes submit_fleet_design to the design profile only', () => {
    expect(outcomeToolsForProfile('design')).toEqual(['submit_fleet_design']);
    for (const p of ['full', 'verdict', 'sweep', 'narrative', 'triage'] as const) {
      expect(outcomeToolsForProfile(p)).not.toContain('submit_fleet_design');
    }
  });

  it('is not a registered chat/MCP tool (never reachable from routes/ai or the MCP server)', () => {
    expect(aiTools.has('submit_fleet_design')).toBe(false);
    expect((TOOL_TIERS as Record<string, unknown>)['submit_fleet_design']).toBeUndefined();
    expect(isOutcomeTool('submit_fleet_design')).toBe(true);
    expect(OUTCOME_MCP_TOOL_NAMES.submit_fleet_design).toBe('mcp__breeze__submit_fleet_design');
  });

  it('submit_fleet_design validates structure and references inside the tool', async () => {
    const tools = buildOutcomeSdkTools(['submit_fleet_design'], { design: FLEET_DESIGN_REFS });
    const tool = tools[0]!;
    expect(tool.name).toBe('submit_fleet_design');

    // Structural: a wildly incomplete submission is rejected by the shared
    // schema's `.parse()` before the referential pass ever runs.
    await expect(tool.handler({ found: {} } as never, {})).rejects.toThrow();

    // Referential: a device id outside the evidence's set is rejected with
    // a path naming exactly where it went wrong.
    const bad = validFleetDesignSubmission();
    bad.functions[0]!.deviceIds = [FD_UNKNOWN_DEVICE];
    await expect(tool.handler(bad as never, {})).rejects.toThrow(/deviceIds\[0\]/);

    const result = await tool.handler(validFleetDesignSubmission() as never, {});
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ status: 'recorded' });
  });

  it('building submit_fleet_design without refs throws (the loop must pass evidence)', () => {
    expect(() => buildOutcomeSdkTools(['submit_fleet_design'])).toThrow(/design refs/);
  });
});

describe('createBreezeMcpServer extraTools collision guard', () => {
  it('throws when an extraTools name collides with a TOOL_TIERS key', () => {
    // Only `.name` matters for the guard; a minimal stand-in avoids fighting
    // TypeScript's structural check for a concrete Zod shape vs. the loose
    // `SdkTool` (= SdkMcpToolDefinition<any>) array element type.
    const collidingTool = {
      name: 'query_devices',
      description: 'collide',
      inputSchema: {},
      handler: async () => ({ content: [{ type: 'text' as const, text: 'x' }] }),
    } as unknown as SdkTool;
    expect(() =>
      createBreezeMcpServer(
        () => ({}) as never,
        undefined,
        undefined,
        undefined,
        [collidingTool],
      )
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Recursive `.describe()` coverage walk (review fix, round 1, minor)
// ---------------------------------------------------------------------------
/**
 * Every LEAF of an outcome tool's Zod shape must carry a `.describe()`: the
 * tool definition is the only place the model is told what a field means, and
 * a bare `z.string()` reaches it as an unexplained slot. A top-level-only
 * check would have missed every field inside `findings[]`, which is where all
 * the interesting ones are.
 *
 * Descent rules, using zod 4's public accessors (`_zod.def.type` for the node
 * kind, `.shape`/`.element`/`.unwrap()`/`.options`):
 *  - `optional`/`nullable` are WRAPPERS: a description on the wrapper counts
 *    for what it wraps (`.nullable().optional().describe(…)` puts it on the
 *    outermost node — see `deviceId`).
 *  - descending into an OBJECT's fields resets the inherited description:
 *    `findings`' own description does not excuse `findings[].title`.
 *  - `record` is a leaf: its description is the whole contract for an open
 *    key/value map, and its key/value schemas are type constraints, not
 *    documented fields.
 *  - `literal` is EXEMPT. The only literals here are the `tool`/`action`
 *    discriminators of the closed `SweepProposedAction` union, whose value IS
 *    its own documentation — and the model is told to copy those two shapes
 *    verbatim from the task prompt anyway.
 */
type ZodNode = {
  description?: string;
  _zod?: { def?: { type?: string } };
  shape?: Record<string, unknown>;
  element?: unknown;
  options?: unknown[];
  unwrap?: () => unknown;
};

function walkLeaves(
  node: unknown, path: string, inherited: boolean, out: Array<{ path: string; described: boolean }>,
): void {
  const zod = node as ZodNode;
  const kind = zod?._zod?.def?.type;
  const described = inherited || Boolean(zod?.description);

  switch (kind) {
    case 'optional':
    case 'nullable':
      walkLeaves(zod.unwrap!(), path, described, out);
      return;
    case 'array':
      walkLeaves(zod.element, `${path}[]`, described, out);
      return;
    case 'object':
      // Reset to `false`: a container's description never excuses its fields.
      for (const [key, child] of Object.entries(zod.shape ?? {})) {
        walkLeaves(child, path ? `${path}.${key}` : key, false, out);
      }
      return;
    case 'union':
      (zod.options ?? []).forEach((option, index) => walkLeaves(option, `${path}|${index}`, described, out));
      return;
    case 'literal':
      return; // exempt — see this block's docstring
    default:
      out.push({ path, described });
  }
}

function allLeaves(shape: Record<string, unknown>): Array<{ path: string; described: boolean }> {
  const out: Array<{ path: string; described: boolean }> = [];
  for (const [key, child] of Object.entries(shape)) walkLeaves(child, key, false, out);
  return out;
}

function undescribedLeaves(shape: Record<string, unknown>): string[] {
  return allLeaves(shape).filter((leaf) => !leaf.described).map((leaf) => leaf.path);
}

function describedLeafPaths(shape: Record<string, unknown>): string[] {
  return allLeaves(shape).filter((leaf) => leaf.described).map((leaf) => leaf.path);
}

describe('remediation_research profile (AI Suggested Fixes W2)', () => {
  it('owns exactly submit_suggestions', () => {
    expect(outcomeToolsForProfile('remediation_research')).toEqual(['submit_suggestions']);
    expect(OUTCOME_MCP_TOOL_NAMES.submit_suggestions).toBe('mcp__breeze__submit_suggestions');
  });
});

describe('submit_suggestions tool (W2)', () => {
  const refs = { deviceOs: 'windows' as const, scriptIds: new Set<string>(), scriptIdsAnyOs: new Set<string>(), playbookIds: new Set<string>() };
  it('refuses to build without research refs (wiring-time failure, like submit_patch_plan)', () => {
    expect(() => buildOutcomeSdkTools(['submit_suggestions'])).toThrow(/requires research refs/);
    expect(buildOutcomeSdkTools(['submit_suggestions'], { research: refs })[0]!.name).toBe('submit_suggestions');
  });
  it('validateOutcomeToolInput returns the server-built outcome', () => {
    expect(validateOutcomeToolInput('submit_suggestions', { summary: 's', items: [] }, refs)).toMatchObject({ noSafeFix: true });
  });
});

// Wisp W05b Task 6 — the assessment profile's five outcome tools.
describe('assessment outcome tools (Wisp W05b)', () => {
  const ASSESSMENT_TOOLS = ['record_concern', 'update_concern', 'nudge', 'propose_action', 'request_specialist'] as const;
  const CONCERN_ID = '00000000-0000-4000-8000-0000000000c1';
  const RUN_ORG_ID = '00000000-0000-4000-8000-0000000000c9';
  const ASSESSMENT_REFS = { assessment: { orgId: RUN_ORG_ID } };

  it('registers the five names in OUTCOME_TOOL_NAMES and OUTCOME_MCP_TOOL_NAMES', () => {
    for (const name of ASSESSMENT_TOOLS) {
      expect(OUTCOME_TOOL_NAMES as readonly string[]).toContain(name);
      expect((OUTCOME_MCP_TOOL_NAMES as Record<string, string>)[name]).toBe(`mcp__breeze__${name}`);
      expect(isOutcomeTool(name)).toBe(true);
    }
  });

  it('outcomeToolsForProfile("assessment") is exactly the five, in order', () => {
    expect(outcomeToolsForProfile('assessment')).toEqual([...ASSESSMENT_TOOLS]);
  });

  it('no assessment outcome-tool name is a TOOL_TIERS key (createBreezeMcpServer collision guard)', () => {
    // Chat's `raise_concern` (Task 11b) lives in TOOL_TIERS; the run-side
    // tool is `record_concern` so the two sets stay disjoint.
    for (const name of ASSESSMENT_TOOLS) {
      expect(Object.prototype.hasOwnProperty.call(TOOL_TIERS, name), name).toBe(false);
      expect(aiTools.has(name), name).toBe(false);
    }
    expect(outcomeToolsForProfile('assessment') as string[]).not.toContain('raise_concern');
  });

  it('the real createBreezeMcpServer accepts the five as extraTools', () => {
    expect(() => createBreezeMcpServer(
      () => ({}) as never, undefined, undefined, undefined,
      buildOutcomeSdkTools(outcomeToolsForProfile('assessment'), ASSESSMENT_REFS),
    )).not.toThrow();
  });

  it('validateOutcomeToolInput("record_concern") throws on a 2001-char summary and accepts a valid one', () => {
    const base = { subject: { kind: 'ticket', id: CONCERN_ID }, severity: 'medium' };
    expect(() => validateOutcomeToolInput('record_concern', { ...base, summary: 'x'.repeat(2001) })).toThrow();
    expect(validateOutcomeToolInput('record_concern', { ...base, summary: 'Ticket waiting 3 days' }))
      .toMatchObject({ summary: 'Ticket waiting 3 days', severity: 'medium' });
  });

  it('validateOutcomeToolInput("update_concern") requires an outcome when resolving', () => {
    expect(() => validateOutcomeToolInput('update_concern', { concernId: CONCERN_ID, status: 'resolved' })).toThrow();
    expect(validateOutcomeToolInput('update_concern', { concernId: CONCERN_ID, status: 'resolved', outcome: 'fixed' }))
      .toMatchObject({ status: 'resolved', outcome: 'fixed' });
  });

  // #11427: the captured (validated) call is what the finalizer applies, so the
  // outcome-implies-resolved transform must survive validateOutcomeToolInput.
  it('validateOutcomeToolInput("update_concern") turns an outcome without a status into a resolve', () => {
    expect(validateOutcomeToolInput('update_concern', { concernId: CONCERN_ID, summary: 'Rebooted', outcome: 'Reboot alert cleared' }))
      .toEqual({ concernId: CONCERN_ID, summary: 'Rebooted', outcome: 'Reboot alert cleared', status: 'resolved' });
  });

  it('update_concern tells the model how to close a concern and that a summary edit keeps it open', () => {
    const [update] = buildOutcomeSdkTools(['update_concern']);
    expect(update!.description).toMatch(/status: 'resolved'/);
    expect(update!.description).toMatch(/outcome/);
    expect(update!.description).toMatch(/keeps it open/i);
  });

  it('validates nudge / propose_action / request_specialist with the shared schemas', () => {
    expect(validateOutcomeToolInput('nudge', { concernId: CONCERN_ID, nextStep: 'Call the customer' }))
      .toMatchObject({ nextStep: 'Call the customer' });
    expect(() => validateOutcomeToolInput('nudge', { concernId: 'not-a-uuid', nextStep: 'x' })).toThrow();
    expect(validateOutcomeToolInput('propose_action', { toolName: 'manage_services', input: {}, reason: 'restart it' }))
      .toMatchObject({ toolName: 'manage_services' });
    expect(() => validateOutcomeToolInput('request_specialist', { kind: 'k', params: {}, reason: 'short' })).toThrow();
  });

  it('builds all five SDK tools', () => {
    const tools = buildOutcomeSdkTools(outcomeToolsForProfile('assessment'), ASSESSMENT_REFS);
    expect(tools.map((t) => t.name)).toEqual([...ASSESSMENT_TOOLS]);
  });

  it('request_specialist (W07) validates kind/params/reason, records, and no longer refuses not_available_until_w07', async () => {
    const [specialist] = buildOutcomeSdkTools(['request_specialist']);
    const result = await specialist!.handler({ kind: 'sweep', params: {}, reason: 'Backups failed twice at Greenwood' }, {});
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(JSON.parse(text)).toEqual({ status: 'recorded' });
    expect(text).not.toContain('not_available_until_w07');
    // A kind outside the specialist policy is rejected (the model retries) …
    await expect(specialist!.handler({ kind: 'run_script', params: {}, reason: 'Backups failed twice at Greenwood' }, {}))
      .rejects.toThrow();
    // … and so is a reason under 10 characters.
    await expect(specialist!.handler({ kind: 'sweep', params: {}, reason: 'x' }, {})).rejects.toThrow();
  });

  it('request_specialist describes post-assessment coordinator handling, approval cards and the cap of 3', () => {
    const [specialist] = buildOutcomeSdkTools(['request_specialist']);
    expect(specialist!.description).not.toMatch(/not available/i);
    expect(specialist!.description).toMatch(/coordinator/i);
    expect(specialist!.description).toMatch(/after the assessment/i);
    expect(specialist!.description).toMatch(/approval/i);
    expect(specialist!.description).toMatch(/\b3\b/);
  });

  it('the recording tools validate and ack without executing anything', async () => {
    const [record] = buildOutcomeSdkTools(['record_concern'], ASSESSMENT_REFS);
    const ok = await record!.handler({ subject: { kind: 'org', id: RUN_ORG_ID }, summary: 's', severity: 'low' }, {});
    expect(JSON.stringify(ok)).toContain('recorded');
    await expect(record!.handler({ subject: { kind: 'org', id: RUN_ORG_ID }, summary: '', severity: 'low' }, {}))
      .rejects.toThrow();
  });

  // #10387: the tool acked `recorded` for an org subject that was not the
  // run's org, and the finalizer then dropped it. It now refuses at call time
  // with the id the model needs, and the refusal is an error result, so the
  // run loop's post hook (which captures only non-error results) never records it.
  it('record_concern needs the run org at wiring time', () => {
    expect(() => buildOutcomeSdkTools(['record_concern'])).toThrow(/requires the run's org id/);
  });

  it('record_concern refuses an org subject that is not the run org, naming the right id', async () => {
    const [record] = buildOutcomeSdkTools(['record_concern'], ASSESSMENT_REFS);
    for (const wrong of ['00000000-0000-0000-0000-000000000000', CONCERN_ID]) {
      const result = await record!.handler({ subject: { kind: 'org', id: wrong }, summary: 'Patch hygiene', severity: 'high' }, {}) as {
        isError?: boolean; content: Array<{ text: string }>;
      };
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0]!.text) as { error: string };
      expect(body.error).toContain(RUN_ORG_ID);
      expect(JSON.stringify(result)).not.toContain('"status":"recorded"');
    }
  });

  it('record_concern still records a non-org subject (its org is pinned by the finalizer)', async () => {
    const [record] = buildOutcomeSdkTools(['record_concern'], ASSESSMENT_REFS);
    const result = await record!.handler({ subject: { kind: 'device', id: CONCERN_ID }, summary: 'Disk full', severity: 'medium' }, {}) as {
      isError?: boolean; content: Array<{ text: string }>;
    };
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toEqual({ status: 'recorded' });
  });
});
