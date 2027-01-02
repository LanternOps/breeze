import { describe, expect, it } from 'vitest';
import { AI_AGENT_LIMIT_DEFAULTS, RESEARCH_EDITABLE_LIMIT_KEYS, type AiAgentDto } from '@breeze/shared';
import {
  ALERT_SEVERITY_KINDS,
  allowsRunScript,
  authorizedScriptCountFor,
  buildAgentSaveBody,
  creatableKinds,
  draftFrom,
  firstFreeKind,
  freeKinds,
  lines,
  toggle,
  toolCapabilitiesChosenToSend,
  type Draft,
} from './agentDraft';

/**
 * Task 13 (#5051), order-of-work step 1: this file pins `buildAgentSaveBody`'s
 * output for a partner draft and an org draft, so a future edit to either
 * `AiAgentForm.tsx`'s drawer or `AgentCreateFlow.tsx`'s guided flow cannot
 * silently diverge the two POST/PATCH bodies — the whole point of extracting
 * this module (spec §4.6).
 */

function baseDraft(overrides: Partial<Draft> = {}): Draft {
  return {
    ownerScope: 'organization',
    kind: 'triage',
    name: 'Triage bot',
    enabled: false,
    mode: 'shadow',
    severities: ['critical', 'high'],
    respectMaintenanceWindows: true,
    toolAllowlist: 'manage_services:restart\nrun_script',
    services: 'spooler',
    paths: '',
    registryKeys: '',
    limits: { ...AI_AGENT_LIMIT_DEFAULTS },
    cooldownSeconds: 900,
    roleIds: ['role-1'],
    instructions: '',
    supervisedActionKeys: [],
    scriptIds: [],
    ticketAutonomousWrites: false,
    ticketWorkRuns: false,
    ticketReplyMode: 'draft',
    alertCategories: [],
    offeringId: null,
    offeringIdTouched: false,
    toolCapabilitiesChosen: [],
    ...overrides,
  };
}

describe('lines', () => {
  it('trims, drops blanks and de-duplicates', () => {
    expect(lines(' a \n\nb\na \n')).toEqual(['a', 'b']);
  });
});

describe('toggle', () => {
  it('adds a value not present and removes one that is', () => {
    expect(toggle(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggle(['a', 'b'], 'a')).toEqual(['b']);
  });
});

describe('freeKinds / firstFreeKind', () => {
  const agents = [
    { id: 'p1', kind: 'triage' as const, ownerScope: 'partner' as const, orgId: null },
    { id: 'o1', kind: 'patch' as const, ownerScope: 'organization' as const, orgId: 'org-1' },
  ] as unknown as Parameters<typeof freeKinds>[0];

  it('excludes a kind already taken on the SAME ownership axis, independently per axis', () => {
    // Fleet Designer (W01) added a fourth kind to AI_AGENT_KINDS — still free
    // on both axes here since no fixture agent holds it.
    expect(freeKinds(agents, 'partner', 'org-1')).toEqual(['patch', 'helpdesk', 'designer']);
    expect(freeKinds(agents, 'organization', 'org-1')).toEqual(['triage', 'helpdesk', 'designer']);
    expect(firstFreeKind(agents, 'partner', 'org-1')).toBe('patch');
  });

  it('never lets one org own a kind another org already owns', () => {
    expect(freeKinds(agents, 'organization', 'org-2')).toEqual(['triage', 'patch', 'helpdesk', 'designer']);
  });
});

describe('draftFrom', () => {
  it('defaults a create draft to shadow mode, switched off, with the given owner scope and kind', () => {
    const draft = draftFrom(null, { ownerScope: 'partner', kind: 'patch' });
    expect(draft.ownerScope).toBe('partner');
    expect(draft.kind).toBe('patch');
    expect(draft.mode).toBe('shadow');
    expect(draft.enabled).toBe(false);
    expect(draft.severities).toEqual(['critical', 'high']);
    expect(draft.cooldownSeconds).toBe(900);
  });

  it('reads a stored alertCategories list into the draft (AI patch agent W04, #5750)', () => {
    const draft = draftFrom(
      { kind: 'patch', ownerScope: 'partner', orgId: null, triggers: { alertCategories: ['patching'] } } as never,
      { ownerScope: 'partner', kind: 'patch' },
    );
    expect(draft.alertCategories).toEqual(['patching']);
  });

  it('defaults ticketWorkRuns to false and reads a stored triggers.ticketWorkRuns', () => {
    expect(draftFrom(null, { ownerScope: 'organization', kind: 'helpdesk' }).ticketWorkRuns).toBe(false);
    const draft = draftFrom(
      { kind: 'helpdesk', ownerScope: 'organization', orgId: 'org-1', triggers: { ticketWorkRuns: true } } as never,
      { ownerScope: 'organization', kind: 'helpdesk' },
    );
    expect(draft.ticketWorkRuns).toBe(true);
  });

  it('writes ticketWorkRuns back in the save body', () => {
    const body = buildAgentSaveBody(baseDraft({ ticketWorkRuns: true }), { isCreate: true, orgId: 'org-1' });
    expect((body.triggers as { ticketWorkRuns?: boolean } | undefined)?.ticketWorkRuns).toBe(true);
  });

  it('defaults ticketReplyMode to draft, reads review, and writes it into the PATCH body', () => {
    expect(draftFrom(null, { ownerScope: 'organization', kind: 'helpdesk' }).ticketReplyMode).toBe('draft');
    const draft = draftFrom(
      { kind: 'helpdesk', ownerScope: 'organization', orgId: 'org-1', triggers: { ticketReplyMode: 'review' } } as never,
      { ownerScope: 'organization', kind: 'helpdesk' },
    );
    expect(draft.ticketReplyMode).toBe('review');
    const body = buildAgentSaveBody(baseDraft({ ticketReplyMode: 'review' }), { isCreate: false, orgId: 'org-1' });
    expect((body.triggers as { ticketReplyMode?: string } | undefined)?.ticketReplyMode).toBe('review');
  });

  it('defaults alertCategories to [] when the agent has none stored', () => {
    const draft = draftFrom(null, { ownerScope: 'partner', kind: 'patch' });
    expect(draft.alertCategories).toEqual([]);
  });

  it('drops a stored severity the shared ALERT_SEVERITIES no longer recognises, rather than crashing', () => {
    const draft = draftFrom(
      {
        kind: 'triage',
        ownerScope: 'organization',
        orgId: 'org-1',
        triggers: { alertSeverities: ['critical', 'not_a_real_severity'] },
      } as never,
      { ownerScope: 'organization', kind: 'triage' },
    );
    expect(draft.severities).toEqual(['critical']);
  });
});

describe('buildAgentSaveBody', () => {
  it('pins the PARTNER draft body: create-only kind/ownerScope, no orgId, live actAssets', () => {
    const draft = baseDraft({ ownerScope: 'partner', mode: 'act', supervisedActionKeys: ['manage_services:restart'] });
    const body = buildAgentSaveBody(draft, { isCreate: true, orgId: null });
    expect(body).toEqual({
      name: 'Triage bot',
      enabled: false,
      mode: 'act',
      triggers: {
        alertSeverities: ['critical', 'high'],
        respectMaintenanceWindows: true,
        ticketAutonomousWrites: false,
        ticketWorkRuns: false,
        ticketReplyMode: 'draft',
      },
      toolAllowlist: ['manage_services:restart', 'run_script'],
      protectedResources: { services: ['spooler'], paths: [], registryKeys: [] },
      limits: { ...AI_AGENT_LIMIT_DEFAULTS },
      cooldownSeconds: 900,
      recipients: { roleIds: ['role-1'] },
      instructions: null,
      actAssets: { supervisedActionKeys: ['manage_services:restart'], scriptIds: [] },
      kind: 'triage',
      ownerScope: 'partner',
    });
  });

  it('pins the ORG draft body: create-only orgId set, actAssets carries scriptIds only (#5049 grant-only keys, #5065 scripts)', () => {
    const draft = baseDraft({
      ownerScope: 'organization',
      mode: 'act',
      supervisedActionKeys: ['manage_services:restart'],
      scriptIds: ['3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b'],
    });
    const body = buildAgentSaveBody(draft, { isCreate: true, orgId: 'org-1' });
    expect(body).toEqual({
      name: 'Triage bot',
      enabled: false,
      mode: 'act',
      triggers: {
        alertSeverities: ['critical', 'high'],
        respectMaintenanceWindows: true,
        ticketAutonomousWrites: false,
        ticketWorkRuns: false,
        ticketReplyMode: 'draft',
      },
      toolAllowlist: ['manage_services:restart', 'run_script'],
      protectedResources: { services: ['spooler'], paths: [], registryKeys: [] },
      limits: { ...AI_AGENT_LIMIT_DEFAULTS },
      cooldownSeconds: 900,
      recipients: { roleIds: ['role-1'] },
      instructions: null,
      actAssets: { scriptIds: ['3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b'] },
      kind: 'triage',
      ownerScope: 'organization',
      orgId: 'org-1',
    });
    // Never the keys: an org row's supervisedActionKeys are grant-only.
    expect(body.actAssets).not.toHaveProperty('supervisedActionKeys');
  });

  it('a PATCH body (isCreate: false) carries the policy fields only — no kind/ownerScope/orgId', () => {
    const draft = baseDraft();
    const body = buildAgentSaveBody(draft, { isCreate: false, orgId: 'org-1' });
    expect(body).not.toHaveProperty('kind');
    expect(body).not.toHaveProperty('ownerScope');
    expect(body).not.toHaveProperty('orgId');
  });

  it('omits triggers.alertSeverities for a kind that never reads it (ALERT_SEVERITY_KINDS)', () => {
    expect(ALERT_SEVERITY_KINDS.has('helpdesk')).toBe(false);
    const draft = baseDraft({ kind: 'helpdesk', ownerScope: 'partner' });
    const body = buildAgentSaveBody(draft, { isCreate: true, orgId: null });
    expect(body.triggers).not.toHaveProperty('alertSeverities');
  });

  // AI patch agent W04 (#5750) — since W04, patch-classified alerts route to
  // the patch agent whose admission reads triggers.alertSeverities like
  // triage's, so 'patch' joined ALERT_SEVERITY_KINDS.
  it('includes triggers.alertSeverities for a patch draft (ALERT_SEVERITY_KINDS since W04)', () => {
    expect(ALERT_SEVERITY_KINDS.has('patch')).toBe(true);
    const draft = baseDraft({ kind: 'patch', ownerScope: 'partner', severities: ['critical'] });
    const body = buildAgentSaveBody(draft, { isCreate: true, orgId: null });
    expect((body.triggers as Record<string, unknown>).alertSeverities).toEqual(['critical']);
  });

  // AI patch agent W04 (#5750), Task 6 — triggers.alertCategories is an
  // undefined-means-unrestricted, `.min(1)` list (same convention as
  // siteIds/deviceGroupIds/ticketCategories — see aiAgents.ts validator).
  // The server's PATCH merge is a shallow `{ ...stored.triggers,
  // ...input.triggers }` (agentService.ts updatePolicyColumns): a key
  // literally absent from the parsed body leaves the stored value alone, and
  // `[]` is rejected by `.min(1)`. There is no representable "clear" value in
  // the current schema, so the only safe send is: the concrete list when
  // non-empty, and the key OMITTED (never `[]`, never `undefined` as a
  // present key — JSON.stringify would drop it anyway) when empty. Clearing
  // an already-set filter therefore does NOT work over a plain PATCH today —
  // see this file's header comment / the task report for the flagged gap.
  it('sends the alert-category filter only for a patch draft, and only when non-empty', () => {
    const draft = baseDraft({ kind: 'patch', alertCategories: ['patching'] });
    const body = buildAgentSaveBody(draft, { isCreate: false, orgId: 'org-1' });
    expect((body.triggers as Record<string, unknown>).alertCategories).toEqual(['patching']);
  });

  it('sends null (never []) when the category filter is cleared on an UPDATE, and omits it on create', () => {
    // `null` is the API's one representable "clear to unrestricted" over the
    // shallow PATCH merge (packages/shared updateAiAgentSchema); `[]` is a 400
    // and an absent key keeps the stored list.
    const draft = baseDraft({ kind: 'patch', alertCategories: [] });
    const body = buildAgentSaveBody(draft, { isCreate: false, orgId: 'org-1' });
    expect((body.triggers as Record<string, unknown>).alertCategories).toBeNull();
    expect(JSON.parse(JSON.stringify(body)).triggers.alertCategories).toBeNull();
    const created = buildAgentSaveBody(draft, { isCreate: true, orgId: 'org-1' });
    expect(created.triggers).not.toHaveProperty('alertCategories');
  });

  it('never sends triggers.alertCategories for a non-patch kind, even when the draft carries a stale value', () => {
    const draft = baseDraft({ kind: 'triage', alertCategories: ['patching'] });
    const body = buildAgentSaveBody(draft, { isCreate: false, orgId: 'org-1' });
    expect(body.triggers).not.toHaveProperty('alertCategories');
  });

  it('sends actAssets.supervisedActionKeys as [] on a partner draft not in act mode, even if the draft holds a stale selection', () => {
    const draft = baseDraft({ ownerScope: 'partner', mode: 'shadow', supervisedActionKeys: ['manage_services:restart'] });
    const body = buildAgentSaveBody(draft, { isCreate: true, orgId: null });
    expect(body.actAssets).toEqual({ supervisedActionKeys: [], scriptIds: [] });
  });

  it('allowsRunScript recognises the bare entry only, like the server (#5065, #5089 review)', () => {
    expect(allowsRunScript('manage_services:restart\nrun_script')).toBe(true);
    // A scoped form never admits run_script server-side (its catalog entry
    // has no action), so it must not unlock the picker here either.
    expect(allowsRunScript('run_script:execute')).toBe(false);
    expect(allowsRunScript('manage_services:restart\nrun_playbook')).toBe(false);
    expect(allowsRunScript('')).toBe(false);
  });
});

describe('authorizedScriptCountFor (#5089 review)', () => {
  const a = 'aaaaaaaa-0000-4000-8000-000000000001';
  const b = 'aaaaaaaa-0000-4000-8000-000000000002';
  const withRunScript = (scriptIds: string[]) => ({ scriptIds, toolAllowlist: 'manage_services:restart\nrun_script' });

  it('with no ceiling counts each distinct id once', () => {
    expect(authorizedScriptCountFor(withRunScript([a, a, b]), null)).toBe(2);
  });

  it('with a ceiling counts only the ids the baseline also lists (partner ∩ org)', () => {
    expect(authorizedScriptCountFor(withRunScript([a, b]), { toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [b] })).toBe(1);
  });

  it('counts nothing when the ceiling bars run_script itself, whatever it lists', () => {
    expect(authorizedScriptCountFor(withRunScript([a]), { toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [a] })).toBe(0);
  });

  it('counts nothing while the draft\'s OWN allowlist does not admit run_script — unticking the capability must not leave "N scripts authorized" standing', () => {
    expect(authorizedScriptCountFor({ scriptIds: [a], toolAllowlist: 'manage_services:restart' }, null)).toBe(0);
    expect(authorizedScriptCountFor({ scriptIds: [a], toolAllowlist: 'run_script:execute' }, null)).toBe(0);
  });
});

describe('buildAgentSaveBody scriptIds (#5089 review)', () => {
  it('sends a cleared list as an explicit [] on both scopes, so a PATCH revokes rather than leaves the stored ids alone', () => {
    const base = draftFrom(null, { ownerScope: 'partner', kind: 'triage' });
    const partner = buildAgentSaveBody({ ...base, scriptIds: [] }, { isCreate: false, orgId: null }) as { actAssets: { scriptIds: string[] } };
    expect(partner.actAssets.scriptIds).toEqual([]);
    const org = buildAgentSaveBody({ ...base, ownerScope: 'organization', scriptIds: [] }, { isCreate: false, orgId: 'org-1' }) as { actAssets: { scriptIds: string[] } };
    expect(org.actAssets.scriptIds).toEqual([]);
  });
});

describe('offeringId in the save body (W05)', () => {
  const opts = (isCreate: boolean) => ({ isCreate, orgId: 'org-1' });
  it('create sends a chosen offering, and nothing for "use the default"', () => {
    expect(buildAgentSaveBody(baseDraft({ offeringId: 'opus', offeringIdTouched: true }), opts(true))).toMatchObject({ offeringId: 'opus' });
    expect(buildAgentSaveBody(baseDraft({ offeringId: null }), opts(true))).not.toHaveProperty('offeringId');
  });
  it('update sends offeringId only when the user changed it (an unrelated edit never re-binds the model)', () => {
    expect(buildAgentSaveBody(baseDraft({ offeringId: 'opus', offeringIdTouched: false }), opts(false))).not.toHaveProperty('offeringId');
    expect(buildAgentSaveBody(baseDraft({ offeringId: null, offeringIdTouched: true }), opts(false))).toMatchObject({ offeringId: null });
  });
  it("draftFrom reads the agent's offering", () => {
    const agent = { offeringId: 'opus' } as unknown as Parameters<typeof draftFrom>[0];
    expect(draftFrom(agent, { ownerScope: 'partner', kind: 'patch' })).toMatchObject({ offeringId: 'opus', offeringIdTouched: false });
  });
});

const row = (kind: string, ownerScope: 'partner' | 'organization', orgId: string | null = null) =>
  ({ id: `${kind}-${ownerScope}`, kind, ownerScope, orgId }) as unknown as AiAgentDto;
const ORDINARY = ['triage', 'patch', 'helpdesk', 'designer'].map((k) => row(k, 'partner'));

describe('creatableKinds / freeKinds and the provisioned research kind (W2, Codex finding 4)', () => {
  it('research is never creatable partner-wide, even when every ordinary kind is taken', () => {
    expect(creatableKinds([], 'partner')).not.toContain('research');
    expect(freeKinds(ORDINARY, 'partner', null)).toEqual([]);
    expect(firstFreeKind(ORDINARY, 'partner', null)).toBeUndefined();
  });

  it('an org may add a research override only on top of a partner research baseline', () => {
    expect(freeKinds([], 'organization', 'o-1')).not.toContain('research');
    expect(freeKinds([row('research', 'partner')], 'organization', 'o-1')).toContain('research');
    expect(freeKinds([row('research', 'partner'), row('research', 'organization', 'o-1')], 'organization', 'o-1')).not.toContain('research');
  });
});

describe('troubleshoot kind (system-provisioned)', () => {
  it('is never creatable at either owner scope, even with a partner baseline', () => {
    expect(creatableKinds([], 'partner')).not.toContain('troubleshoot');
    expect(creatableKinds([row('troubleshoot', 'partner')], 'organization')).not.toContain('troubleshoot');
    expect(freeKinds([], 'organization', 'o-1')).not.toContain('troubleshoot');
  });

  it('a troubleshoot PATCH carries only name and enabled', () => {
    const body = buildAgentSaveBody(
      baseDraft({ kind: 'troubleshoot', ownerScope: 'partner', mode: 'shadow', name: ' Device troubleshooting (built-in) ', enabled: false }),
      { isCreate: false, orgId: null },
    );
    expect(body).toEqual({ name: 'Device troubleshooting (built-in)', enabled: false });
  });
});

describe('research save-body projection (W2)', () => {
  const research = (over: Partial<Draft> = {}) => baseDraft({
    kind: 'research', ownerScope: 'partner', mode: 'act', name: 'Fix research (built-in)', enabled: true,
    limits: { ...AI_AGENT_LIMIT_DEFAULTS, researchDeepBudgetCentsPerRun: 40 }, ...over,
  });

  it('a research PATCH carries only name, enabled and the research caps', () => {
    const body = buildAgentSaveBody(research(), { isCreate: false, orgId: null });
    expect(Object.keys(body).sort()).toEqual(['enabled', 'limits', 'name']);
    expect(Object.keys(body.limits as object).sort()).toEqual([...RESEARCH_EDITABLE_LIMIT_KEYS].sort());
    expect((body.limits as Record<string, number>).researchDeepBudgetCentsPerRun).toBe(40);
  });

  it('a research org-override create adds only the create-only identity fields and mode act', () => {
    const body = buildAgentSaveBody(research({ ownerScope: 'organization' }), { isCreate: true, orgId: 'o-1' });
    expect(Object.keys(body).sort()).toEqual(['enabled', 'kind', 'limits', 'mode', 'name', 'orgId', 'ownerScope']);
    expect(body).toMatchObject({ kind: 'research', ownerScope: 'organization', orgId: 'o-1', mode: 'act' });
  });

  it('every other kind is unchanged (negative control)', () => {
    expect(buildAgentSaveBody(baseDraft(), { isCreate: false, orgId: 'o-1' })).toHaveProperty('toolAllowlist');
  });
});

// #13236 W2 (T2.12) — `toolCapabilitiesChosen` records which capabilities the
// operator chose in full. It is a picker record with no effect on authority:
// the body carries it only when the caller passes a value (the forms pass the
// live set once the catalog is loaded and the ceiling question is settled);
// research and troubleshoot bodies never carry it.
describe('toolCapabilitiesChosen in the draft and save body (#13236 W2)', () => {
  const ceiling = { toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] };

  it('draftFrom carries the stored list, and [] when the DTO lacks it', () => {
    const stored = draftFrom(
      { kind: 'triage', ownerScope: 'partner', orgId: null, toolCapabilitiesChosen: ['services_startup', 'tickets'] } as never,
      { ownerScope: 'partner', kind: 'triage' },
    );
    expect(stored.toolCapabilitiesChosen).toEqual(['services_startup', 'tickets']);
    expect(draftFrom({ kind: 'triage', ownerScope: 'partner', orgId: null } as never, { ownerScope: 'partner', kind: 'triage' }).toolCapabilitiesChosen).toEqual([]);
    expect(draftFrom(null, { ownerScope: 'partner', kind: 'triage' }).toolCapabilitiesChosen).toEqual([]);
  });

  it('buildAgentSaveBody includes it only when opts.toolCapabilitiesChosen is defined', () => {
    const draft = baseDraft({ toolCapabilitiesChosen: ['services_startup'] });
    expect(buildAgentSaveBody(draft, { isCreate: false, orgId: 'o-1' })).not.toHaveProperty('toolCapabilitiesChosen');
    expect(buildAgentSaveBody(draft, { isCreate: true, orgId: 'o-1' })).not.toHaveProperty('toolCapabilitiesChosen');
    expect(buildAgentSaveBody(draft, { isCreate: false, orgId: 'o-1', toolCapabilitiesChosen: ['tickets'] }).toolCapabilitiesChosen).toEqual(['tickets']);
    expect(buildAgentSaveBody(draft, { isCreate: true, orgId: 'o-1', toolCapabilitiesChosen: [] }).toolCapabilitiesChosen).toEqual([]);
  });

  it('never for research or troubleshoot bodies', () => {
    const opts = { isCreate: false, orgId: null, toolCapabilitiesChosen: ['tickets'] };
    expect(buildAgentSaveBody(baseDraft({ kind: 'research', ownerScope: 'partner' }), opts)).not.toHaveProperty('toolCapabilitiesChosen');
    expect(buildAgentSaveBody(baseDraft({ kind: 'research', ownerScope: 'organization' }), { ...opts, isCreate: true, orgId: 'o-1' })).not.toHaveProperty('toolCapabilitiesChosen');
    expect(buildAgentSaveBody(baseDraft({ kind: 'troubleshoot', ownerScope: 'partner' }), opts)).not.toHaveProperty('toolCapabilitiesChosen');
  });

  it('toolCapabilitiesChosenToSend: the live set once the catalog is loaded and the ceiling question is settled, otherwise nothing', () => {
    const draft = baseDraft({ toolCapabilitiesChosen: ['services_startup'] });
    expect(toolCapabilitiesChosenToSend(draft, { catalogLoaded: true, ceilingState: 'not_applicable', ceiling: null })).toEqual(['services_startup']);
    expect(toolCapabilitiesChosenToSend(draft, { catalogLoaded: true, ceilingState: 'resolved', ceiling })).toEqual(['services_startup']);
    expect(toolCapabilitiesChosenToSend(draft, { catalogLoaded: false, ceilingState: 'not_applicable', ceiling: null })).toBeUndefined();
    expect(toolCapabilitiesChosenToSend(draft, { catalogLoaded: true, ceilingState: 'loading', ceiling: null })).toBeUndefined();
    expect(toolCapabilitiesChosenToSend(draft, { catalogLoaded: true, ceilingState: 'failed', ceiling: null })).toBeUndefined();
    expect(toolCapabilitiesChosenToSend(draft, { catalogLoaded: true, ceilingState: 'resolved', ceiling: null })).toBeUndefined();
  });
});
