import { describe, expect, it } from 'vitest';
import { AI_AGENT_RUN_GOAL_MAX_CHARS, AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS } from '@breeze/shared';
import {
  buildRunTrace,
  capRunGoal,
  mapTicketProposal,
  mapWorkspaceSteps,
  projectAnalysisScope,
  projectRunChain,
  projectRunTraceIntents,
  type RunTraceChainRowInput,
  type RunTraceRunInput,
} from './runTrace';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const DEVICE_ID = '44444444-4444-4444-8444-444444444444';
const INTENT_ID = '55555555-5555-4555-8555-555555555555';

function baseRun(overrides: Partial<RunTraceRunInput> = {}): RunTraceRunInput {
  return {
    id: RUN_ID,
    agentId: AGENT_ID,
    orgId: ORG_ID,
    deviceId: DEVICE_ID,
    alertId: null,
    anomalyIncidentId: null,
    triggerKind: 'manual',
    modeAtStart: 'shadow',
    status: 'completed',
    summary: 'Restarted the print spooler.',
    // Phase 2 wave P2-2 (scheduled sweeps), Task A7 — `null`/`{}` for every
    // non-sweep run; the sweep projection reads the occurrence + kinds off
    // `triggerRef` (see `projectSweep`).
    scheduleId: null,
    triggerRef: {},
    // Phase 2 wave P2-3 (weekly org narrative), Task A7 — the report_runs
    // artifact a narrative run was materialised into; `null` everywhere else.
    reportRunId: null,
    outcome: {},
    // P2-4 (#4191), Task A10 — see RunTraceRunInput.intentIds's docstring.
    // Empty by default; ticketProposal-specific tests below override it.
    intentIds: [],
    turnCount: 3,
    costCents: 12,
    errorCode: null,
    queuedAt: new Date('2026-08-28T10:00:00.000Z'),
    startedAt: new Date('2026-08-28T10:00:01.000Z'),
    finishedAt: new Date('2026-08-28T10:00:30.000Z'),
    ...overrides,
  };
}

const AGENT = { name: 'Triage Agent', kind: 'triage' as const };
const DEVICE = { hostname: 'WKS-042' };

describe('buildRunTrace — safe projection (#3828)', () => {
  it('maps a full wave-4/5 outcome into executed, then proposed, then denied trace entries', () => {
    const detail = buildRunTrace(
      baseRun({
        outcome: {
          executedActions: [
            {
              tool: 'manage_services',
              action: 'restart',
              executionId: 'exec-1',
              result: 'ok',
              durationMs: 340,
              execution: 'succeeded',
              verification: 'passed',
              verifyDetail: 'service running',
              actOpKey: 'manage_services.restart',
              actTargetName: 'Spooler',
            },
          ],
          proposedActions: [
            {
              tool: 'run_script',
              action: 'invoke',
              args: { scriptId: 'abc', secretParam: 'super-secret-value' },
              intentId: INTENT_ID,
              downgradeReason: 'missing identity field',
            },
          ],
          deniedActions: [{ tool: 'delete_registry_key', reason: 'protected resource' }],
          toolExecutionCount: 2,
          runVerdict: 'partial',
          budgetExceeded: false,
          wallClockExceeded: false,
          maxTurnsExceeded: false,
        },
      }),
      AGENT,
      DEVICE,
      [],
      [],
    );

    expect(detail.schemaVersion).toBe(1);
    expect(detail.runVerdict).toBe('partial');
    expect(detail.agentName).toBe('Triage Agent');
    expect(detail.deviceHostname).toBe('WKS-042');
    expect(detail.trace).toEqual([
      {
        kind: 'executed',
        tool: 'manage_services',
        action: 'restart',
        result: 'ok',
        durationMs: 340,
        execution: 'succeeded',
        verification: 'passed',
        verifyDetail: 'service running',
        actOpKey: 'manage_services.restart',
        actTargetName: 'Spooler',
      },
      {
        kind: 'proposed',
        tool: 'run_script',
        action: 'invoke',
        intentId: INTENT_ID,
        intentError: undefined,
        downgradeReason: 'missing identity field',
      },
      { kind: 'denied', tool: 'delete_registry_key', reason: 'protected resource' },
    ]);
  });

  it('never carries the proposed action\'s raw args onto the trace, even when present on the source outcome', () => {
    const detail = buildRunTrace(
      baseRun({
        outcome: {
          proposedActions: [
            {
              tool: 'run_script',
              args: { toolInput: 'ignored-key-name-collision', secret: 'zzz-leak-marker-zzz' },
            },
          ],
        },
      }),
      AGENT,
      null,
      [],
      [],
    );

    const json = JSON.stringify(detail);
    for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
      expect(json).not.toContain(`"${forbidden}"`);
    }
    // The nested secret value itself must not have leaked through either.
    expect(json).not.toContain('zzz-leak-marker-zzz');
  });

  it('tolerates a wave-3-era outcome with no runVerdict/execution/verification fields at all', () => {
    const detail = buildRunTrace(
      baseRun({
        outcome: {
          executedActions: [
            { tool: 'get_processes', executionId: 'exec-9', result: 'ok', durationMs: 50 },
          ],
          proposedActions: [],
          deniedActions: [],
          toolExecutionCount: 1,
          // no runVerdict, no budgetExceeded/wallClockExceeded/maxTurnsExceeded
        },
      }),
      AGENT,
      null,
      [],
      [],
    );

    expect(detail.runVerdict).toBeNull();
    expect(detail.budgetExceeded).toBe(false);
    expect(detail.wallClockExceeded).toBe(false);
    expect(detail.maxTurnsExceeded).toBe(false);
    expect(detail.trace).toEqual([
      {
        kind: 'executed',
        tool: 'get_processes',
        action: undefined,
        result: 'ok',
        durationMs: 50,
        execution: undefined,
        verification: undefined,
        verifyDetail: undefined,
        actOpKey: undefined,
        actTargetName: undefined,
      },
    ]);
  });

  it('tolerates a completely empty/malformed outcome object without throwing', () => {
    const detail = buildRunTrace(baseRun({ outcome: {} }), AGENT, null, [], []);
    expect(detail.trace).toEqual([]);
    expect(detail.runVerdict).toBeNull();
    expect(detail.ticketProposal).toBeNull();
  });

  describe('ticketProposal (wave 6 PR 3, #3828, Task 4)', () => {
    it('projects a ticket run\'s ticketProposal verbatim (it is already text-only)', () => {
      const detail = buildRunTrace(
        baseRun({
          triggerKind: 'ticket',
          deviceId: null,
          outcome: {
            findings: [],
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            ticketProposal: {
              version: 1,
              summary: 'The print spooler was stuck; a restart would likely fix it.',
              draftReply: 'Hi — please try restarting your computer; this often clears it.',
              fields: { priority: { value: 'normal', confidence: 0.9 } },
              notes: ['Spooler.exe pegged at 100% CPU'],
            },
          },
        }),
        AGENT,
        null,
        [],
        [],
      );

      expect(detail.ticketProposal).toEqual({
        version: 1,
        summary: 'The print spooler was stuck; a restart would likely fix it.',
        draftReply: 'Hi — please try restarting your computer; this often clears it.',
        fields: { priority: { value: 'normal', confidence: 0.9 } },
        device: undefined,
        draftResolutionNote: undefined,
        notes: ['Spooler.exe pegged at 100% CPU'],
      });
    });

    it('is null for a non-ticket run (no ticketProposal on the outcome at all)', () => {
      const detail = buildRunTrace(baseRun({ outcome: { findings: [] } }), AGENT, DEVICE, [], []);
      expect(detail.ticketProposal).toBeNull();
    });

    describe('intentIds + draftsWritten (P2-4, #4191, Task A10)', () => {
      const PROPOSAL_OUTCOME = {
        ticketProposal: { version: 1, summary: 'Restart the spooler.', notes: [] },
      };

      it('projects the run\'s own intent_ids column as ticketProposal.intentIds', () => {
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [INTENT_ID] }),
          AGENT, null, [], [],
        );
        expect(detail.ticketProposal?.intentIds).toEqual([INTENT_ID]);
      });

      it('leaves intentIds undefined (not an empty array) when the run created none', () => {
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [] }),
          AGENT, null, [], [],
        );
        expect(detail.ticketProposal?.intentIds).toBeUndefined();
      });

      it('projects the caller\'s live ticket_drafts rows as draftsWritten', () => {
        const draftRows = [{ id: 'draft-1', kind: 'reply' as const, content: 'Hi — try restarting your computer.', state: 'active' as const }];
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [] }),
          AGENT, null, [], [], new Map(), null, draftRows,
        );
        expect(detail.ticketProposal?.draftsWritten).toEqual([{ kind: 'reply', draftId: 'draft-1' }]);
      });

      it('leaves draftsWritten undefined when no draft rows are linked to the run', () => {
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [] }),
          AGENT, null, [], [], new Map(), null, [],
        );
        expect(detail.ticketProposal?.draftsWritten).toBeUndefined();
      });

      // Issue #4467 — draftReply/draftResolutionNote (the proposal's OWN
      // text, persisted at proposal time) and draftsWritten (a live
      // ticket_drafts read) are two representations of the same draft and
      // used to be sourced independently, so they could disagree — e.g. a
      // technician edits the draft on the ticket's "AI draft" surface after
      // it's written, and the run-detail page would keep showing the STALE
      // originally-proposed text under "Draft reply" while draftsWritten
      // correctly still pointed at the (now-edited) row. Once a
      // `ticket_drafts` row exists for a kind, its live `content` is the
      // single source of truth for that kind's text on the DTO — the
      // proposal's own text is used only as a pre-write preview, before the
      // intent has released and the row exists at all (see
      // RunTraceDraftRowInput's docstring). This is a derivation off ONE
      // source per kind, not two independently-synced copies.
      it('derives draftReply from the live ticket_drafts content once written, never disagreeing with draftsWritten', () => {
        const draftRows = [{ id: 'draft-1', kind: 'reply' as const, content: 'EDITED on the ticket after approval.', state: 'active' as const }];
        const detail = buildRunTrace(
          baseRun({
            triggerKind: 'ticket',
            outcome: {
              ticketProposal: {
                version: 1,
                summary: 'Restart the spooler.',
                draftReply: 'Originally proposed text, now stale.',
                notes: [],
              },
            },
            intentIds: [],
          }),
          AGENT, null, [], [], new Map(), null, draftRows,
        );
        expect(detail.ticketProposal?.draftReply).toBe('EDITED on the ticket after approval.');
        expect(detail.ticketProposal?.draftsWritten).toEqual([{ kind: 'reply', draftId: 'draft-1' }]);
      });

      it('derives draftResolutionNote from the live ticket_drafts content once written', () => {
        const draftRows = [
          { id: 'draft-2', kind: 'resolution_note' as const, content: 'Live resolution note content.', state: 'active' as const },
        ];
        const detail = buildRunTrace(
          baseRun({
            triggerKind: 'ticket',
            outcome: {
              ticketProposal: {
                version: 1,
                summary: 'Restart the spooler.',
                draftResolutionNote: 'Stale proposed resolution note.',
                notes: [],
              },
            },
            intentIds: [],
          }),
          AGENT, null, [], [], new Map(), null, draftRows,
        );
        expect(detail.ticketProposal?.draftResolutionNote).toBe('Live resolution note content.');
      });

      // Issue #4467 review round 1 — the `draft` tool executor supersedes-
      // then-inserts on every call (including its own unique-violation retry
      // path), so more than one `ticket_drafts` row of the SAME kind can end
      // up linked to one run_id: one `superseded`, one `active`. The route
      // orders `draftRows` newest-first, but `pickDraftText` must not just
      // trust ordering — it explicitly prefers the `active` row so a stale
      // superseded row can never win even if it happened to sort first.
      it('prefers the active row over a superseded one when two draftRows share the same kind', () => {
        const draftRows = [
          { id: 'draft-old', kind: 'reply' as const, content: 'STALE superseded text.', state: 'superseded' as const },
          { id: 'draft-new', kind: 'reply' as const, content: 'Current active text.', state: 'active' as const },
        ];
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [] }),
          AGENT, null, [], [], new Map(), null, draftRows,
        );
        expect(detail.ticketProposal?.draftReply).toBe('Current active text.');
        // draftsWritten still lists BOTH rows — it is an audit trail of
        // every write, not just the currently-active one.
        expect(detail.ticketProposal?.draftsWritten).toEqual([
          { kind: 'reply', draftId: 'draft-old' },
          { kind: 'reply', draftId: 'draft-new' },
        ]);
      });

      it('derives both draftReply and draftResolutionNote independently when a run wrote one of each kind', () => {
        const draftRows = [
          { id: 'draft-reply-1', kind: 'reply' as const, content: 'Live reply text.', state: 'active' as const },
          { id: 'draft-note-1', kind: 'resolution_note' as const, content: 'Live resolution text.', state: 'active' as const },
        ];
        const detail = buildRunTrace(
          baseRun({
            triggerKind: 'ticket',
            outcome: {
              ticketProposal: {
                version: 1,
                summary: 'Restart the spooler.',
                draftReply: 'Stale proposed reply.',
                draftResolutionNote: 'Stale proposed note.',
                notes: [],
              },
            },
            intentIds: [],
          }),
          AGENT, null, [], [], new Map(), null, draftRows,
        );
        expect(detail.ticketProposal?.draftReply).toBe('Live reply text.');
        expect(detail.ticketProposal?.draftResolutionNote).toBe('Live resolution text.');
        expect(detail.ticketProposal?.draftsWritten).toEqual([
          { kind: 'reply', draftId: 'draft-reply-1' },
          { kind: 'resolution_note', draftId: 'draft-note-1' },
        ]);
      });

      it('falls back to the proposal\'s own draftReply text when no ticket_drafts row has been written yet (pending intent)', () => {
        const detail = buildRunTrace(
          baseRun({
            triggerKind: 'ticket',
            outcome: {
              ticketProposal: {
                version: 1,
                summary: 'Restart the spooler.',
                draftReply: 'Proposed but not yet approved.',
                notes: [],
              },
            },
            intentIds: [],
          }),
          AGENT, null, [], [], new Map(), null, [],
        );
        expect(detail.ticketProposal?.draftReply).toBe('Proposed but not yet approved.');
        expect(detail.ticketProposal?.draftsWritten).toBeUndefined();
      });

      it('issue #4462 — projects outcome.ticketTriageSkipped as ticketProposal.skipped', () => {
        const detail = buildRunTrace(
          baseRun({
            triggerKind: 'ticket',
            outcome: {
              ...PROPOSAL_OUTCOME,
              ticketTriageSkipped: [{ item: 'fields', reason: 'below_confidence_floor' }],
            },
            intentIds: [],
          }),
          AGENT, null, [], [],
        );
        expect(detail.ticketProposal?.skipped).toEqual([
          { item: 'fields', reason: 'below_confidence_floor' },
        ]);
      });

      it('issue #4462 — leaves skipped undefined (not an empty array) when nothing was skipped', () => {
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [] }),
          AGENT, null, [], [],
        );
        expect(detail.ticketProposal?.skipped).toBeUndefined();
      });

      // Issue #4467 changed what this guards: `content` now legitimately
      // flows through to `draftReply`/`draftResolutionNote` (that's the
      // fix — see `pickDraftText`), so the invariant worth a tripwire is
      // narrower than "content never reaches the DTO at all": the
      // `draftsWritten` array's OWN entries must still carry id/kind only,
      // never a `content` key, so a written draft's text is exposed exactly
      // once on the wire (via draftReply/draftResolutionNote) and not
      // duplicated a second time inside draftsWritten.
      it('draftsWritten entries never carry draft content — only id/kind — even though that content now feeds draftReply/draftResolutionNote', () => {
        const draftRows = [{ id: 'draft-1', kind: 'resolution_note' as const, content: 'leak-marker-zzz', state: 'active' as const }];
        const detail = buildRunTrace(
          baseRun({ triggerKind: 'ticket', outcome: PROPOSAL_OUTCOME, intentIds: [] }),
          AGENT, null, [], [], new Map(), null, draftRows,
        );
        // The content DOES legitimately reach draftResolutionNote now.
        expect(detail.ticketProposal?.draftResolutionNote).toBe('leak-marker-zzz');
        // ...but never a second time, inside draftsWritten's own entries.
        const json = JSON.stringify(detail.ticketProposal?.draftsWritten);
        expect(json).not.toContain('leak-marker-zzz');
        expect(json).not.toContain('"content"');
      });
    });

    it('never carries an args/toolInput/toolOutput/arguments key even if a malformed outcome tried to smuggle one in', () => {
      const detail = buildRunTrace(
        baseRun({
          outcome: {
            ticketProposal: {
              summary: 'x',
              notes: [],
              // Deliberately malformed input (not a real `TicketProposalOutcome`
              // field) — proves the mapper picks named fields rather than
              // spreading the source object onto the DTO.
              args: { secret: 'leak-marker' },
            },
          },
        }),
        AGENT,
        null,
        [],
        [],
      );
      const json = JSON.stringify(detail.ticketProposal);
      for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
        expect(json).not.toContain(`"${forbidden}"`);
      }
      expect(json).not.toContain('leak-marker');
    });
  });

  describe('anomalyIncidentId (wave 6 PR 4, #3828 Task 1)', () => {
    it('projects the triggering incident id for an anomaly-triggered run', () => {
      const detail = buildRunTrace(
        baseRun({ triggerKind: 'anomaly', anomalyIncidentId: 'incident-1' }),
        AGENT, DEVICE, [], [],
      );
      expect(detail.anomalyIncidentId).toBe('incident-1');
    });

    it('is null for every other trigger kind', () => {
      const detail = buildRunTrace(baseRun(), AGENT, DEVICE, [], []);
      expect(detail.anomalyIncidentId).toBeNull();
    });
  });

  it('defends against a corrupted non-array outcome field by treating it as empty', () => {
    const detail = buildRunTrace(
      baseRun({ outcome: { executedActions: 'not-an-array', proposedActions: null } }),
      AGENT,
      null,
      [],
      [],
    );
    expect(detail.trace).toEqual([]);
  });

  it('maps ledger rows to the safe projection only (toolName/status/durations/error)', () => {
    const detail = buildRunTrace(
      baseRun(),
      AGENT,
      DEVICE,
      [
        {
          toolName: 'run_script',
          status: 'completed',
          durationMs: 210,
          createdAt: new Date('2026-08-28T10:00:05.000Z'),
          completedAt: new Date('2026-08-28T10:00:06.000Z'),
          errorMessage: null,
        },
      ],
      [],
    );
    expect(detail.ledger).toEqual([
      {
        toolName: 'run_script',
        status: 'completed',
        durationMs: 210,
        createdAt: '2026-08-28T10:00:05.000Z',
        completedAt: '2026-08-28T10:00:06.000Z',
        errorMessage: null,
      },
    ]);
  });

  it('maps intent rows to id/status/actionName/approvalScope/decidedVia (+ the caller\'s approval row, null when none) only', () => {
    const detail = buildRunTrace(
      baseRun(),
      AGENT,
      DEVICE,
      [],
      [
        {
          id: INTENT_ID,
          status: 'pending_approval',
          actionName: 'manage_services.restart',
          approvalScope: 'four_eyes',
          decidedVia: null,
        },
      ],
    );
    expect(detail.intents).toEqual([
      {
        id: INTENT_ID,
        status: 'pending_approval',
        actionName: 'manage_services.restart',
        approvalScope: 'four_eyes',
        decidedVia: null,
        actionLabel: null,
        approvalRequestId: null,
        riskSummary: null,
      },
    ]);
  });

  it('carries the caller\'s own approval row: its id, label and impact text', () => {
    const detail = buildRunTrace(baseRun(), AGENT, DEVICE, [], [{
      id: INTENT_ID,
      status: 'pending_approval',
      actionName: 'manage_groups',
      approvalScope: 'supervised',
      decidedVia: null,
      approvalRequestId: '99999999-9999-4999-8999-999999999999',
      actionLabel: 'Create dynamic device group (see request for rule): "Web"',
      riskSummary: 'Creates device group "Web" with the rule: Hostname starts with "web"',
    }]);
    expect(detail.intents[0]).toMatchObject({
      approvalRequestId: '99999999-9999-4999-8999-999999999999',
      actionLabel: 'Create dynamic device group (see request for rule): "Web"',
      riskSummary: 'Creates device group "Web" with the rule: Hostname starts with "web"',
    });
  });

  it('is null for deviceHostname when the run has no device', () => {
    const detail = buildRunTrace(baseRun({ deviceId: null }), AGENT, null, [], []);
    expect(detail.deviceId).toBeNull();
    expect(detail.deviceHostname).toBeNull();
  });

  // Review fix (#3828): the route left-joins ai_agents (not innerJoin) because
  // a partner-wide agent's row (#2135) is RLS-invisible to an org-scoped
  // caller even though the run it produced stays visible. `agent: null` is
  // how that shows up here — the run must still produce a full DTO, with
  // agentName/agentKind null rather than the run vanishing (404).
  it('is null for agentName/agentKind when the agent is null (RLS-hidden partner-wide agent)', () => {
    const detail = buildRunTrace(baseRun(), null, DEVICE, [], []);
    expect(detail.agentName).toBeNull();
    expect(detail.agentKind).toBeNull();
    expect(detail.id).toBe(RUN_ID);
  });

  // Phase 2 wave P2-1 (alert verdicts), Task 8: the real `alertVerdict`
  // projection, replacing the unconditional `null` placeholder.
  describe('alertVerdict projection (P2-1, Task 8)', () => {
    it('is null when the outcome carries no alertVerdict (every full-profile run, and a verdict run that has not produced one yet)', () => {
      const detail = buildRunTrace(baseRun({ outcome: {} }), AGENT, DEVICE, [], []);
      expect(detail.alertVerdict).toBeNull();
    });

    it('projects a verdict run\'s outcome (with no intent attempt recorded — disposition defaults not_created), and the whole detail DTO leaks no tripwire key', () => {
      const detail = buildRunTrace(
        baseRun({
          alertId: null,
          outcome: {
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            alertVerdict: {
              classification: 'recurring_pattern',
              confidence: 0.83,
              rationale: 'Same disk alert fires nightly at 02:00; self-heals within the hour.',
              pattern: { kind: 'daily', evidenceAlertIds: ['aaaa1111-1111-4111-8111-111111111111'] },
              suggestedAction: {
                tool: 'manage_alerts', action: 'suppress',
                alertId: 'aaaa1111-1111-4111-8111-111111111111', suppressDuration: 24,
              },
            },
            // No `alertVerdictIntent` on this outcome — projectAlertVerdict
            // must still produce a full `suggestedAction` sub-object rather
            // than throwing on the missing second argument.
          },
        }),
        AGENT,
        DEVICE,
        [],
        [],
      );

      expect(detail.alertVerdict).toEqual({
        classification: 'recurring_pattern',
        confidence: 0.83,
        rationale: 'Same disk alert fires nightly at 02:00; self-heals within the hour.',
        patternKind: 'daily',
        evidenceAlertIds: ['aaaa1111-1111-4111-8111-111111111111'],
        suggestedAction: { tool: 'manage_alerts', action: 'suppress', disposition: 'not_created', reason: null },
      });

      // Leak-tripwire over the WHOLE detail DTO, not just the alertVerdict
      // sub-object — same convention as the proposed-action tripwire test
      // above. `suppressDuration` is on the raw suggestedAction but must
      // not survive the projection either.
      const json = JSON.stringify(detail);
      for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
        expect(json).not.toContain(`"${forbidden}"`);
      }
      expect(json).not.toContain('suppressDuration');
    });

    // Review round 1 (IMPORTANT 2): the disposition/reason of a suggestion's
    // Tier-2 intent attempt must reach the wire alongside the verdict.
    it('projects outcome.alertVerdictIntent onto suggestedAction.disposition/reason', () => {
      const detail = buildRunTrace(
        baseRun({
          alertId: null,
          outcome: {
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            alertVerdict: {
              classification: 'actionable',
              confidence: 0.9,
              rationale: 'Disk at 96% and climbing; safe to suppress while capacity is added.',
              suggestedAction: {
                tool: 'manage_alerts', action: 'suppress',
                alertId: 'aaaa1111-1111-4111-8111-111111111111', suppressDuration: 24,
              },
            },
            alertVerdictIntent: { disposition: 'not_created', reason: 'no_eligible_approvers' },
          },
        }),
        AGENT,
        DEVICE,
        [],
        [],
      );

      expect(detail.alertVerdict?.suggestedAction).toEqual({
        tool: 'manage_alerts', action: 'suppress', disposition: 'not_created', reason: 'no_eligible_approvers',
      });
    });
  });

  // Phase 2 wave P2-2 (scheduled sweeps), Task A7.
  describe('sweep projection (P2-2, Task A7)', () => {
    const SCHEDULE_ID = '66666666-6666-4666-8666-666666666666';

    it('is null for every non-sweep run (no sweepFindings on the outcome)', () => {
      const detail = buildRunTrace(baseRun({ outcome: {} }), AGENT, DEVICE, [], []);
      expect(detail.sweep).toBeNull();
    });

    it('projects a sweep run\'s findings with batched hostnames and leaks no tripwire key', () => {
      const detail = buildRunTrace(
        baseRun({
          deviceId: null,
          triggerKind: 'schedule',
          scheduleId: SCHEDULE_ID,
          triggerRef: {
            scheduleId: SCHEDULE_ID,
            occurrenceKey: '2026-08-29T06:00:00Z',
            sweepKinds: ['service_down'],
          },
          outcome: {
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            sweepFindings: {
              summary: 'One service is down.',
              findings: [{
                kind: 'service_down',
                severity: 'critical',
                deviceId: DEVICE_ID,
                title: 'Spooler is stopped',
                detail: 'Spooler has been stopped for 3 days.',
                evidence: { state: 'stopped' },
                proposedAction: {
                  tool: 'manage_services', action: 'restart',
                  deviceId: DEVICE_ID, serviceName: 'Spooler',
                },
              }],
            },
            sweepProposals: [{
              findingIndex: 0,
              tool: 'manage_services',
              action: 'restart',
              deviceId: DEVICE_ID,
              disposition: 'intent_created',
              intentId: INTENT_ID,
            }],
            sweepEvidenceTruncated: false,
          },
        }),
        AGENT,
        null,
        [],
        [],
        new Map([[DEVICE_ID, 'WS-ACCT-04']]),
      );

      expect(detail.sweep).toEqual({
        scheduleId: SCHEDULE_ID,
        occurrenceKey: '2026-08-29T06:00:00Z',
        actSummary: null,
        kinds: ['service_down'],
        summary: 'One service is down.',
        evidenceTruncated: false,
        findings: [{
          kind: 'service_down',
          severity: 'critical',
          deviceId: DEVICE_ID,
          deviceHostname: 'WS-ACCT-04',
          deviceDisplayName: null,
          title: 'Spooler is stopped',
          detail: 'Spooler has been stopped for 3 days.',
          evidence: { state: 'stopped' },
          proposal: {
            tool: 'manage_services',
            action: 'restart',
            disposition: 'intent_created',
            reason: null,
            intentId: INTENT_ID,
            // The empty `intents` array passed to buildRunTrace above has no
            // row for INTENT_ID, so the live outcome is unknown.
            outcome: null,
            cohort: null,
            stoppedBy: null,
          },
        }],
      });

      const json = JSON.stringify(detail);
      for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
        expect(json).not.toContain(`"${forbidden}"`);
      }
      expect(json).not.toContain('proposedAction');
      expect(json).not.toContain('serviceName');
    });

    // #4189 bug fix: a finding that omitted `deviceId` (the model didn't
    // repeat the id it already put on `proposedAction`) must still project a
    // resolved device and hostname — never "—" — via the proposal record.
    it('projects the proposal device and hostname for a finding that omitted its own deviceId', () => {
      const detail = buildRunTrace(
        baseRun({
          deviceId: null,
          triggerKind: 'schedule',
          scheduleId: SCHEDULE_ID,
          triggerRef: { scheduleId: SCHEDULE_ID, sweepKinds: ['service_down'] },
          outcome: {
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            sweepFindings: {
              summary: 'One service is down.',
              findings: [{
                kind: 'service_down',
                severity: 'critical',
                // deviceId intentionally omitted — only the proposal names it.
                title: 'Spooler is stopped',
                detail: 'Spooler has been stopped for 3 days.',
                evidence: { state: 'stopped' },
                proposedAction: {
                  tool: 'manage_services', action: 'restart',
                  deviceId: DEVICE_ID, serviceName: 'Spooler',
                },
              }],
            },
            sweepProposals: [{
              findingIndex: 0,
              tool: 'manage_services',
              action: 'restart',
              deviceId: DEVICE_ID,
              disposition: 'intent_created',
              intentId: INTENT_ID,
            }],
            sweepEvidenceTruncated: false,
          },
        }),
        AGENT,
        null,
        [],
        [],
        new Map([[DEVICE_ID, 'WS-ACCT-04']]),
        null, [], null, null, [], null, null,
        new Map([[DEVICE_ID, 'Front desk']]),
      );

      expect(detail.sweep?.findings[0]?.deviceId).toBe(DEVICE_ID);
      expect(detail.sweep?.findings[0]?.deviceHostname).toBe('WS-ACCT-04');
      expect(detail.sweep?.findings[0]?.deviceDisplayName).toBe('Front desk');
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 wave P2-3 (weekly org narrative), task 6 — leak tripwire.
  //
  // The weekly `NarrativeContext` is a whole organization's activity,
  // assembled under a SYSTEM db context that bypasses RLS. It exists to be
  // rendered into ONE prompt. `buildRunTrace` is a named-field projection, so
  // the guarantee is structural rather than filtered — this case pins it, and
  // pins it against the shape a future task is most likely to reach for
  // (stashing the context on the outcome "so the report can quote it").
  // -------------------------------------------------------------------------
  describe('narrative run projection (P2-3)', () => {
    const SCHEDULE_ID = '77777777-7777-4777-8777-777777777777';

    it('never carries the weekly narrative context onto the trace, even when the outcome holds one', () => {
      const detail = buildRunTrace(
        baseRun({
          deviceId: null,
          triggerKind: 'schedule',
          scheduleId: SCHEDULE_ID,
          triggerRef: { scheduleId: SCHEDULE_ID, occurrenceKey: '2026-08-31T07:00:00Z', kind: 'narrative' },
          outcome: {
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            narrative: {
              version: 1,
              headline: 'A quiet week.',
              sections: [{ key: 'overview', title: 'Overview', bullets: ['Nothing needed a person.'] }],
              markdown: '# A quiet week.\n\n## Overview\n- Nothing needed a person.',
            },
            // Not a field of `AgentRunOutcome` — deliberately forged onto the
            // stored jsonb, which is exactly how this would reach the DTO if
            // the projection ever became a spread.
            narrativeContext: {
              org: { name: 'Acme Dental', partnerName: 'zzz-leak-marker-zzz' },
              unavailable: ['alerts.suppressedInWindow'],
              toolInput: { secret: 'zzz-leak-marker-zzz' },
            },
          } as never,
        }),
        AGENT,
        null,
        [],
        [],
      );

      const json = JSON.stringify(detail);
      for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
        expect(json).not.toContain(`"${forbidden}"`);
      }
      for (const forbidden of ['narrativeContext', 'context', 'unavailable', 'partnerName']) {
        expect(json, `trace must not carry "${forbidden}"`).not.toContain(`"${forbidden}"`);
      }
      expect(json).not.toContain('zzz-leak-marker-zzz');
      // Control: the run itself still projected — a trace that dropped
      // everything would pass every assertion above vacuously.
      expect(detail.id).toBe(RUN_ID);
      expect(detail.status).toBe('completed');

      // The narrative IS projected (a run that produced one must render), and
      // still leaks nothing — this is the discriminating half of the tripwire
      // above, which would otherwise pass on a DTO that dropped everything.
      expect(detail.narrative?.headline).toBe('A quiet week.');
      expect(detail.narrative?.sections.map((s) => s.key)).toEqual(['overview']);
    });

    it('projects the artifact linkage a narrative run was materialised into', () => {
      const REPORT_ID = '88888888-8888-4888-8888-888888888888';
      const REPORT_RUN_ID = '99999999-9999-4999-8999-999999999999';

      const detail = buildRunTrace(
        baseRun({
          deviceId: null,
          triggerKind: 'schedule',
          scheduleId: SCHEDULE_ID,
          reportRunId: REPORT_RUN_ID,
          outcome: {
            narrative: {
              version: 1,
              headline: 'A quiet week.',
              sections: [{ key: 'overview', title: 'Overview', bullets: ['Nothing needed a person.'] }],
              markdown: '# A quiet week.',
            },
            narrativeReport: { reportId: REPORT_ID, reportRunId: REPORT_RUN_ID },
          } as never,
        }),
        AGENT,
        null,
        [],
        [],
        new Map(),
        {
          reportId: REPORT_ID,
          periodStart: '2026-08-24T07:00:00+02:00',
          periodEnd: '2026-08-31T07:00:00+02:00',
          contextTruncated: true,
        },
      );

      expect(detail.reportRunId).toBe(REPORT_RUN_ID);
      expect(detail.narrative).toMatchObject({
        reportRunId: REPORT_RUN_ID,
        reportId: REPORT_ID,
        downloadPath: `/api/reports/runs/${REPORT_RUN_ID}/download`,
        periodStart: '2026-08-24T07:00:00+02:00',
        periodEnd: '2026-08-31T07:00:00+02:00',
        contextTruncated: true,
      });
    });

    it('projects null narrative/reportRunId for every non-narrative run', () => {
      const detail = buildRunTrace(baseRun(), AGENT, DEVICE, [], []);

      expect(detail.narrative).toBeNull();
      expect(detail.reportRunId).toBeNull();
    });
  });

  // ---------------------------------------------------------------------
  // Fleet Designer W01 (#5651), Task 9 — the design run projection.
  // ---------------------------------------------------------------------
  describe('design run projection (W01)', () => {
    const SCHEDULE_ID = '77777777-7777-4777-8777-777777777777';
    const REPORT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const REPORT_RUN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    function fleetDesignOutcome(overrides: Record<string, unknown> = {}) {
      return {
        schemaVersion: 1,
        generatedAt: '2026-09-12T07:00:00.000Z',
        markdown: '# Fleet Design',
        thresholds: { confidence: 0.6, precursors: {} },
        sections: {
          found: { summary: [], findings: [] },
          functions: [
            { functionKey: 'file_server', deviceIds: ['dev-1'], confidence: 0.9, evidence: [] },
            { functionKey: 'domain_controller', deviceIds: ['dev-2'], confidence: 0.8, evidence: [] },
          ],
          monitoring: [],
          retired: [],
          automation: [],
          legacy: [],
          baseline: { notes: [], numbers: { alertsPer100EndpointsPerMonth: null, ticketsPerMonth: null, precursors: [] } },
          unsure: { lowConfidenceFunctions: [], unreachableDevices: [], needsHuman: [], roleCorrections: [] },
        },
        ...overrides,
      };
    }

    it('projects functionCount and reportRunId for a design run', () => {
      const detail = buildRunTrace(
        baseRun({
          deviceId: null,
          triggerKind: 'schedule',
          scheduleId: SCHEDULE_ID,
          reportRunId: REPORT_RUN_ID,
          outcome: {
            fleetDesign: fleetDesignOutcome(),
            fleetDesignReport: { reportId: REPORT_ID, reportRunId: REPORT_RUN_ID },
          } as never,
        }),
        AGENT,
        null,
        [],
        [],
        new Map(),
        null,
        [],
        { reportId: REPORT_ID, generatedAt: '2026-09-12T07:00:00.000Z', evidenceTruncated: false },
      );

      expect(detail.reportRunId).toBe(REPORT_RUN_ID);
      expect(detail.fleetDesign).toMatchObject({
        reportRunId: REPORT_RUN_ID,
        reportId: REPORT_ID,
        functionCount: 2,
      });
    });

    it('projects null fleetDesign for every non-design run', () => {
      const detail = buildRunTrace(baseRun(), AGENT, DEVICE, [], []);

      expect(detail.fleetDesign).toBeNull();
    });
  });
});

describe('buildRunTrace — patch plan (AI patch agent W01)', () => {
  const D = '00000000-0000-4000-8000-0000000000d1';
  it('projects the patch plan with hostnames and dispositions, and null for every other run', () => {
    const run = {
      ...baseRun(),
      profile: 'patch',
      deviceId: null,
      scheduleId: null,
      outcome: {
        proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0,
        patchPlan: {
          schemaVersion: 1, summary: 'One device behind.', posture: { compliancePct: 90, devicesAtRisk: 1, oldestOutstandingDays: 12 },
          items: [{ class: 'install', severity: 'high', deviceId: D, patchIds: ['p'], title: 'Install', detail: 'why', evidenceRef: 'e' }],
          dispositions: [{ index: 0, class: 'install', deviceId: D, disposition: 'recorded' }],
          evidenceTruncated: false, generatedAt: '2026-09-14T02:00:00.000Z',
        },
      },
    } as unknown as Parameters<typeof buildRunTrace>[0];
    const detail = buildRunTrace(run, AGENT, null, [], [], new Map([[D, 'WS-01']]));
    expect(detail.patch).toMatchObject({ summary: 'One device behind.', recordedCount: 1 });
    expect(detail.patch!.items[0]).toMatchObject({ deviceHostname: 'WS-01', disposition: 'recorded' });
    expect(detail.findingsToReview).toBe(1);
    expect(buildRunTrace(baseRun(), AGENT, DEVICE, [], []).patch).toBeNull();
  });
});

describe('buildRunTrace — analysis projection (execution plane W04)', () => {
  const HANDLE = '66666666-6666-4666-8666-666666666666';

  it('projects the analysis outcome and the compute numbers', () => {
    const detail = buildRunTrace(
      baseRun({
        deviceId: null,
        computeCents: 13,
        outcome: {
          analysis: {
            summary: 'three devices share a failing disk model',
            findings: [{
              title: 'SMART pre-fail on 3 devices',
              severity: 'high',
              detail: 'reallocated sector count climbing',
              artifactHandles: [HANDLE],
            }],
            artifactHandles: [HANDLE],
            proposedActions: [{
              tool: 'manage_alerts', args: { alertId: 'a1' }, rationale: 'superseded',
            }],
          },
          computeUsageEstimated: true,
        },
      }),
      AGENT,
      null,
      [],
      [],
    );
    expect(detail.analysis?.artifactHandles).toEqual([HANDLE]);
    expect(detail.analysis?.findings[0]?.severity).toBe('high');
    expect(detail.analysis?.proposedActions).toHaveLength(1);
    expect(detail.computeCents).toBe(13);
    expect(detail.computeUsageEstimated).toBe(true);
  });

  it('leaves analysis null and compute zero for a non-analysis run', () => {
    const detail = buildRunTrace(baseRun(), AGENT, DEVICE, [], []);
    expect(detail.analysis).toBeNull();
    expect(detail.computeCents).toBe(0);
    // Absent flag reads false, never undefined — the UI branches on it.
    expect(detail.computeUsageEstimated).toBe(false);
  });
});

describe('mapWorkspaceSteps (execution-plane spec §5.8)', () => {
  it('projects well-formed steps in ordinal order', () => {
    const steps = mapWorkspaceSteps([
      { ordinal: 2, language: 'bash', scriptArtifactHandle: 'b', exitCode: 1, timedOut: false, durationMs: 40, stdoutArtifactHandle: null },
      { ordinal: 1, language: 'python', scriptArtifactHandle: 'a', exitCode: 0, timedOut: false, durationMs: 1820, stdoutArtifactHandle: 'c' },
    ]);
    expect(steps.map((s) => s.ordinal)).toEqual([1, 2]);
    expect(steps[0]!.language).toBe('python');
  });

  it('drops a malformed entry rather than rendering a half-step', () => {
    // `ai_run_workspaces.steps` is jsonb written by the worker. A schema change
    // or a partial write must degrade to "we cannot show this step", never to a
    // step whose exit code is `undefined` rendered as success.
    const steps = mapWorkspaceSteps([
      { ordinal: 1, language: 'python', exitCode: 0, timedOut: false, durationMs: 10, scriptArtifactHandle: null, stdoutArtifactHandle: null },
      { ordinal: 'two', language: 'perl' },
      null,
      'nonsense',
    ]);
    expect(steps).toHaveLength(1);
  });

  it('returns an empty list for a null or non-array column', () => {
    expect(mapWorkspaceSteps(null)).toEqual([]);
    expect(mapWorkspaceSteps({ steps: [] })).toEqual([]);
  });
});

describe('analysis chain and scope (W06)', () => {
  const row = (o: Partial<RunTraceChainRowInput>): RunTraceChainRowInput => ({
    id: 'r0',
    continuedFromRunId: null,
    chainDepth: 0,
    status: 'completed',
    costCents: 40,
    computeCents: 9,
    goal: 'g',
    queuedAt: new Date('2026-11-13T10:00:00Z'),
    ...o,
  });

  it('projectRunChain is null for an unchained run (fewer than two rows)', () => {
    expect(projectRunChain([])).toBeNull();
    expect(projectRunChain([row({})])).toBeNull();
  });

  it('projectRunChain orders by depth, then queued time, then id, and numbers steps from depth', () => {
    const steps = projectRunChain([
      row({ id: 'b2', chainDepth: 1, continuedFromRunId: 'r0', queuedAt: new Date('2026-11-13T10:05:00Z') }),
      row({ id: 'r0' }),
      row({ id: 'a2', chainDepth: 1, continuedFromRunId: 'r0', queuedAt: new Date('2026-11-13T10:05:00Z') }),
      row({ id: 'c3', chainDepth: 2, continuedFromRunId: 'a2', costCents: 70, computeCents: null }),
    ])!;
    expect(steps.map((s) => [s.id, s.step])).toEqual([['r0', 1], ['a2', 2], ['b2', 2], ['c3', 3]]);
    expect(steps[0]!.costCents).toBe(49); // cost + compute
    expect(steps[3]!.costCents).toBe(70); // null compute reads 0
    expect(steps[3]!.queuedAt).toBe('2026-11-13T10:00:00.000Z');
    expect(steps[1]!.continuedFromRunId).toBe('r0');
  });

  it('projectRunChain caps each step goal like the run goal', () => {
    const steps = projectRunChain([row({ goal: 'x'.repeat(500) }), row({ id: 'r1', chainDepth: 1, goal: '  ' })])!;
    expect(steps[0]!.goal).toHaveLength(AI_AGENT_RUN_GOAL_MAX_CHARS);
    expect(steps[1]!.goal).toBeNull();
  });

  it('capRunGoal trims, nulls blank and non-string goals, and caps at 300 chars with an ellipsis', () => {
    expect(capRunGoal('  x  ')).toBe('x');
    expect(capRunGoal('   ')).toBeNull();
    expect(capRunGoal(42)).toBeNull();
    expect(capRunGoal(undefined)).toBeNull();
    const capped = capRunGoal('a'.repeat(400))!;
    expect(capped).toHaveLength(AI_AGENT_RUN_GOAL_MAX_CHARS);
    expect(capped.endsWith('…')).toBe(true);
    expect(capRunGoal('a'.repeat(AI_AGENT_RUN_GOAL_MAX_CHARS))).toBe('a'.repeat(AI_AGENT_RUN_GOAL_MAX_CHARS));
  });

  it('projectAnalysisScope uses the frozen scope, names the site, and falls back for a pre-W02 run', () => {
    expect(
      projectAnalysisScope(
        { handles: [], deviceIds: ['d1', 'd2'], region: 'us', scope: { kind: 'org', siteId: null, deviceCount: 412 } },
        null,
      ),
    ).toEqual({ kind: 'org', siteId: null, siteName: null, deviceCount: 412 });
    expect(
      projectAnalysisScope(
        { handles: [], deviceIds: ['d1'], region: 'us', scope: { kind: 'site', siteId: 's1', deviceCount: 1 } },
        'Main office',
      ),
    ).toEqual({ kind: 'site', siteId: 's1', siteName: 'Main office', deviceCount: 1 });
    // pre-W02: no scope key, explicit device list
    expect(projectAnalysisScope({ handles: [], deviceIds: ['d1', 'd2', 'd3'], region: 'eu' }, null)).toEqual({
      kind: 'devices',
      siteId: null,
      siteName: null,
      deviceCount: 3,
    });
    expect(projectAnalysisScope({ handles: [], deviceIds: [], region: 'eu' }, null)).toBeNull();
    expect(projectAnalysisScope(null, null)).toBeNull();
    expect(projectAnalysisScope(undefined, null)).toBeNull();
  });

  it('projectAnalysisScope shows no scope for a corrupt jsonb scope rather than misreporting it as a device list', () => {
    // A site or org run also freezes its expanded device list, so falling back
    // to "N selected devices" would misstate what the run could see.
    expect(
      projectAnalysisScope(
        { handles: [], deviceIds: ['d1'], region: 'us', scope: { kind: 'galaxy' } } as never,
        null,
      ),
    ).toBeNull();
    expect(
      projectAnalysisScope(
        { handles: [], deviceIds: ['d1', 'd2'], region: 'us', scope: { kind: 'org', siteId: null } } as never,
        null,
      ),
    ).toBeNull();
  });

  it('buildRunTrace carries lineage, goal, scope and chain for an analysis run', () => {
    const dto = buildRunTrace(
      baseRun({
        profile: 'analysis',
        continuedFromRunId: 'r0',
        chainRootRunId: 'r0',
        chainDepth: 1,
        triggerRef: { source: 'chat_analysis', goal: 'correlate BSODs' },
        stagedInputs: {
          handles: [],
          deviceIds: ['d1'],
          region: 'us',
          scope: { kind: 'org', siteId: null, deviceCount: 412 },
        },
      }),
      null, null, [], [], new Map(), null, [], null, null, [], null,
      { chainRows: [row({ id: 'r0' }), row({ id: RUN_ID, chainDepth: 1, continuedFromRunId: 'r0' })], siteName: null },
    );
    expect(dto).toMatchObject({
      continuedFromRunId: 'r0',
      chainRootRunId: 'r0',
      chainDepth: 1,
      analysisGoal: 'correlate BSODs',
      analysisScope: { kind: 'org', deviceCount: 412 },
    });
    expect(dto.chain).toHaveLength(2);
  });

  it('buildRunTrace defaults every new field for a non-analysis or pre-W03 run', () => {
    const dto = buildRunTrace(baseRun({ triggerRef: { goal: 'not analysis' } }), null, null, [], []);
    expect(dto).toMatchObject({
      continuedFromRunId: null,
      chainRootRunId: null,
      chainDepth: 0,
      analysisGoal: null,
      analysisScope: null,
      chain: null,
    });
  });

  it('buildRunTrace leaves goal, scope and chain null on a non-analysis run even when inputs are passed', () => {
    const dto = buildRunTrace(
      baseRun({
        profile: 'full',
        triggerRef: { goal: 'x' },
        stagedInputs: { handles: [], deviceIds: ['d1'], region: 'us' },
      }),
      null, null, [], [], new Map(), null, [], null, null, [], null,
      { chainRows: [row({}), row({ id: 'r1', chainDepth: 1 })], siteName: null },
    );
    expect(dto).toMatchObject({ analysisGoal: null, analysisScope: null, chain: null });
  });
});

describe('mapTicketProposal across proposal versions (W01, #12384)', () => {
  it('maps a stored v1 proposal unchanged and adds no v2 fields', () => {
    const dto = mapTicketProposal({ version: 1, summary: 'Old.' }, [], [], undefined);
    expect(dto).toMatchObject({ version: 1, summary: 'Old.' });
    expect(dto).not.toHaveProperty('draftReplyClass');
    expect(dto).not.toHaveProperty('deviceWork');
  });

  it('maps a v2 proposal class and deviceWork', () => {
    const dto = mapTicketProposal({
      version: 2, summary: 's', draftReply: 'r', draftReplyClass: 'status_update',
      deviceWork: { warranted: true, goal: 'Check spooler' },
    }, [], [], undefined);
    expect(dto).toMatchObject({ version: 2, draftReplyClass: 'status_update', deviceWork: { warranted: true, goal: 'Check spooler' } });
  });
});

describe('projectRunTraceIntents (#4176 W05)', () => {
  it('projects exactly the run page\'s intent fields, including the caller\'s approval row', () => {
    const rows = [{
      id: 'i-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: null, decidedVia: null,
      actionLabel: 'Restart Spooler', approvalRequestId: 'ar-1', riskSummary: 'Restarts the Spooler service', arguments: { secret: 'x' },
    }];
    expect(projectRunTraceIntents(rows as never)).toEqual([{
      id: 'i-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: null, decidedVia: null,
      actionLabel: 'Restart Spooler', approvalRequestId: 'ar-1', riskSummary: 'Restarts the Spooler service',
    }]);
  });

  it('missing label and approval row project as null', () => {
    const [dto] = projectRunTraceIntents([{ id: 'i-2', status: 'completed', actionName: 'x', approvalScope: null, decidedVia: 'session_tap' }] as never);
    expect(dto).toMatchObject({ actionLabel: null, approvalRequestId: null });
  });
});
