/**
 * Wisp event check-ins W04 (#11493, #10410) — the trigger predicates
 * (services/wisp/checkInTriggers.ts). The DB is a chain stub returning the
 * subject row each test sets: these tests pin the predicate, the ceiling
 * scope and the evidence. The real reads (one per kind, joins included) run
 * against Postgres in __tests__/integration/wispCheckInTriggers.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[], selects: 0, fields: {} as Record<string, unknown> }));
vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'innerJoin', 'leftJoin', 'where']) chain[m] = () => chain;
  chain.limit = async () => h.rows;
  return {
    db: { select: (fields: Record<string, unknown>) => { h.selects += 1; h.fields = fields; return chain; } },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WispCheckInRow } from '../../db/schema/wispCheckIns';
import { OUTPUT_WINDOW_CHARS } from './checkInEvidence';
import type { GrantCeiling } from './grantAuthority';
import {
  AI_AGENT_RUN_SETTLED_STATUSES,
  evaluateCheckInTrigger,
  evidenceWithin,
  loadTriggerSubject,
  subjectOrgId,
  triggerSubjectScope,
  type TriggerSubject,
} from './checkInTriggers';

const PARTNER = '00000000-0000-4000-8000-000000000b01';
const OTHER_PARTNER = '00000000-0000-4000-8000-000000000b02';
const ORG = '00000000-0000-4000-8000-000000000d01';
const OUTSIDE_ORG = '00000000-0000-4000-8000-000000000d09';
const SITE = '00000000-0000-4000-8000-000000000501';
const SUBJECT = '00000000-0000-4000-8000-000000000f01';
const NOW = new Date('2026-11-08T12:00:00.000Z');
const FINISHED = new Date('2026-11-08T11:58:00.000Z');

const ceiling = (over: Partial<GrantCeiling> = {}): GrantCeiling => ({
  assessmentAutonomy: { pinned: null, live: 'ask' },
  grantId: '00000000-0000-4000-8000-000000000a01',
  revisionId: '00000000-0000-4000-8000-000000000a02',
  partnerId: PARTNER,
  grantorUserId: '00000000-0000-4000-8000-000000000c01',
  scopeOrgId: null,
  partnerWide: false,
  orgIds: new Set([ORG]),
  siteIds: null,
  permissionKeys: new Set(['devices:read', 'scripts:read', 'ai_agents:read']),
  toolAllowlist: null,
  deniedTools: new Set(),
  orgTerms: new Map(),
  status: 'active',
  ...over,
});

type Window = { head: string; tail: string; chars: number };
const whole = (value: string): Window => ({ head: value, tail: '', chars: Array.from(value).length });
/** What the loader selects for an output: both ends and the length of each stream (checkInTriggers.ts outputFields). */
const printed = (stdout: string | Window = '', stderr: string | Window = '', recordedError: string | null = null) => {
  const [out, err] = [stdout, stderr].map((w) => (typeof w === 'string' ? whole(w) : w)) as [Window, Window];
  return {
    stdoutHead: out.head, stdoutTail: out.tail, stdoutChars: out.chars,
    stderrHead: err.head, stderrTail: err.tail, stderrChars: err.chars, recordedError,
  };
};

const row = (triggerKind: WispCheckInRow['triggerKind'], triggerSubjectId: string | null = SUBJECT) =>
  ({ id: '00000000-0000-4000-8000-000000000e01', triggerKind, triggerSubjectId }) as Pick<WispCheckInRow, 'id' | 'triggerKind' | 'triggerSubjectId'>;

beforeEach(() => {
  h.rows = [];
  h.selects = 0;
});

describe('evaluateCheckInTrigger — device_online', () => {
  const device = (over: Record<string, unknown> = {}) => ({ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'online', lastSeenAt: FINISHED, ...over });

  it('met when the device is online, with its status and last-seen time as evidence', async () => {
    h.rows = [device()];
    expect(await evaluateCheckInTrigger(row('device_online'), ceiling(), NOW)).toEqual({
      state: 'met',
      evidence: { kind: 'device_online', status: 'online', at: FINISHED.toISOString(), lastSeenAt: FINISHED.toISOString() },
    });
  });

  it('pending while the device is anything but online', async () => {
    for (const status of ['offline', 'maintenance', 'updating', 'pending', 'decommissioned']) {
      h.rows = [device({ status })];
      expect(await evaluateCheckInTrigger(row('device_online'), ceiling(), NOW)).toEqual({ state: 'pending', stateLine: 'the device is still offline' });
    }
  });

  it('Review Focus 4: a deleted device is gone/subject_deleted', async () => {
    h.rows = [];
    expect(await evaluateCheckInTrigger(row('device_online'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'subject_deleted' });
  });

  it('Review Focus 4: a device moved to an org outside ceiling.orgIds is gone/outside_ceiling, even when it is online', async () => {
    h.rows = [device({ orgId: OUTSIDE_ORG })];
    expect(await evaluateCheckInTrigger(row('device_online'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'outside_ceiling' });
  });

  it('a device outside a site-restricted ceiling is gone/outside_ceiling; inside it is evaluated', async () => {
    h.rows = [device()];
    expect(await evaluateCheckInTrigger(row('device_online'), ceiling({ siteIds: new Set(['00000000-0000-4000-8000-000000000599']) }), NOW))
      .toEqual({ state: 'gone', reason: 'outside_ceiling' });
    expect((await evaluateCheckInTrigger(row('device_online'), ceiling({ siteIds: new Set([SITE]) }), NOW)).state).toBe('met');
  });

  it("another partner's device reads as deleted, never as outside (no existence oracle)", async () => {
    h.rows = [device({ partnerId: OTHER_PARTNER })];
    expect(await evaluateCheckInTrigger(row('device_online'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'subject_deleted' });
  });
});

describe('evaluateCheckInTrigger — script_finished', () => {
  const exec = (over: Record<string, unknown> = {}) => ({
    orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: FINISHED, exitCode: 0, ...printed('scan ok'), ...over,
  });

  it('met on every terminal status, carrying the exit code and the output head', async () => {
    for (const status of ['completed', 'failed', 'timeout', 'cancelled']) {
      h.rows = [exec({ status, exitCode: status === 'completed' ? 0 : 1 })];
      expect(await evaluateCheckInTrigger(row('script_finished'), ceiling(), NOW)).toEqual({
        state: 'met',
        evidence: { kind: 'script_finished', status, at: FINISHED.toISOString(), exitCode: status === 'completed' ? 0 : 1, outputHead: 'scan ok' },
      });
    }
  });

  it('pending while queued or running', async () => {
    for (const status of ['pending', 'queued', 'running', 'cancelling']) {
      h.rows = [exec({ status, completedAt: null, exitCode: null })];
      expect(await evaluateCheckInTrigger(row('script_finished'), ceiling(), NOW)).toEqual({ state: 'pending', stateLine: 'the script is still running' });
    }
  });

  it('a deleted execution is gone/subject_deleted; one in an org outside the ceiling is gone/outside_ceiling', async () => {
    h.rows = [];
    expect(await evaluateCheckInTrigger(row('script_finished'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'subject_deleted' });
    h.rows = [exec({ orgId: OUTSIDE_ORG })];
    expect(await evaluateCheckInTrigger(row('script_finished'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'outside_ceiling' });
  });

  it('carries both ends of a long output, stderr and the recorded error', async () => {
    h.rows = [exec({
      status: 'failed', exitCode: 1,
      ...printed(
        { head: `Pre-flight passed\n${'step done\n'.repeat(3_000)}`, tail: `${'step done\n'.repeat(3_000)}RESULT: ABORTED`, chars: 250_000 },
        'Access is denied.', 'exit status 1',
      ),
    })];
    const met = await evaluateCheckInTrigger(row('script_finished'), ceiling(), NOW);
    expect(met).toMatchObject({ state: 'met', evidence: { exitCode: 1, errorOutput: 'Access is denied.', error: 'exit status 1' } });
    const evidence = met.state === 'met' ? met.evidence : null;
    expect(evidence!.outputHead).toMatch(/^Pre-flight passed/);
    expect(evidence!.outputTail).toMatch(/RESULT: ABORTED$/);
    expect(evidence!.outputOmitted).toBeGreaterThan(200_000);
  });

  it('carries no output field for a script that printed nothing', async () => {
    h.rows = [exec(printed())];
    const silent = await evaluateCheckInTrigger(row('script_finished'), ceiling(), NOW);
    expect(silent).toEqual({ state: 'met', evidence: { kind: 'script_finished', status: 'completed', at: FINISHED.toISOString(), exitCode: 0 } });
  });
});

describe('evaluateCheckInTrigger — command_finished', () => {
  const cmd = (over: Record<string, unknown> = {}) => ({ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: FINISHED, exitCode: '0', ...printed(), ...over });

  it('met on completed / failed / cancelled, with the exit code from the result when there is one', async () => {
    for (const status of ['completed', 'failed', 'cancelled']) {
      h.rows = [cmd({ status, exitCode: status === 'cancelled' ? null : '2' })];
      expect(await evaluateCheckInTrigger(row('command_finished'), ceiling(), NOW)).toEqual({
        state: 'met',
        evidence: { kind: 'command_finished', status, at: FINISHED.toISOString(), exitCode: status === 'cancelled' ? null : 2 },
      });
    }
  });

  // The prompt told the run "its result is in the evidence below", and the
  // evidence held an exit code only.
  it('carries what the command returned when the grant may run commands, and only its size and error otherwise', async () => {
    h.rows = [cmd(printed('Volume C: healthy', '1 warning', 'partial'))];
    const canRun = ceiling({ permissionKeys: new Set(['devices:read', 'devices:execute']) });
    expect(await evaluateCheckInTrigger(row('command_finished'), canRun, NOW)).toMatchObject({
      state: 'met', evidence: { outputHead: 'Volume C: healthy', errorOutput: '1 warning', error: 'partial' },
    });
    const readOnly = await evaluateCheckInTrigger(row('command_finished'), ceiling(), NOW);
    expect(readOnly).toEqual({
      state: 'met',
      evidence: { kind: 'command_finished', status: 'completed', at: FINISHED.toISOString(), exitCode: 0, outputOmitted: 'Volume C: healthy'.length, error: 'partial' },
    });
  });

  it('pending while pending or sent', async () => {
    for (const status of ['pending', 'sent']) {
      h.rows = [cmd({ status, completedAt: null, exitCode: null })];
      expect(await evaluateCheckInTrigger(row('command_finished'), ceiling(), NOW)).toEqual({ state: 'pending', stateLine: 'the command is still pending' });
    }
  });

  it('gone when deleted or outside the ceiling', async () => {
    h.rows = [];
    expect(await evaluateCheckInTrigger(row('command_finished'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'subject_deleted' });
    h.rows = [cmd({ orgId: OUTSIDE_ORG })];
    expect(await evaluateCheckInTrigger(row('command_finished'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'outside_ceiling' });
  });
});

describe('evaluateCheckInTrigger — run_settled', () => {
  const run = (over: Record<string, unknown> = {}) => ({ orgId: ORG, partnerId: PARTNER, siteId: null, status: 'completed', finishedAt: FINISHED, ...over });

  it('met on every settled status, the evaluation time standing in when finished_at is unset', async () => {
    for (const status of AI_AGENT_RUN_SETTLED_STATUSES) {
      h.rows = [run({ status, finishedAt: status === 'awaiting_approval' ? null : FINISHED })];
      expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({
        state: 'met',
        evidence: { kind: 'run_settled', status, at: (status === 'awaiting_approval' ? NOW : FINISHED).toISOString() },
      });
    }
  });

  // #11965: a run parked on approval is not settled while any step it proposed
  // is still open (waiting for a person, approved but not yet run, or running).
  it('pending while awaiting_approval with open steps; met once none is open', async () => {
    h.rows = [run({ status: 'awaiting_approval', finishedAt: FINISHED, openSteps: 2 })];
    expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({ state: 'pending', stateLine: 'the run is still going' });
    h.rows = [run({ status: 'awaiting_approval', finishedAt: FINISHED, openSteps: '1' })];
    expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({ state: 'pending', stateLine: 'the run is still going' });
    h.rows = [run({ status: 'awaiting_approval', finishedAt: FINISHED, openSteps: 0 })];
    expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({
      state: 'met', evidence: { kind: 'run_settled', status: 'awaiting_approval', at: FINISHED.toISOString() },
    });
  });

  it('an open-step count never holds back a run in any other settled status', async () => {
    h.rows = [run({ status: 'completed', openSteps: 3 })];
    expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toMatchObject({ state: 'met' });
  });

  it('pending while queued or running', async () => {
    for (const status of ['queued', 'running']) {
      h.rows = [run({ status, finishedAt: null })];
      expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({ state: 'pending', stateLine: 'the run is still going' });
    }
  });

  it('gone when deleted or outside the ceiling', async () => {
    h.rows = [];
    expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'subject_deleted' });
    h.rows = [run({ orgId: OUTSIDE_ORG })];
    expect(await evaluateCheckInTrigger(row('run_settled'), ceiling(), NOW)).toEqual({ state: 'gone', reason: 'outside_ceiling' });
  });
});

describe('evaluateCheckInTrigger — a time row', () => {
  it('has no trigger to evaluate and reads nothing', async () => {
    await expect(evaluateCheckInTrigger(row('time', null), ceiling(), NOW)).rejects.toThrow(/not an event check-in/);
    expect(h.selects).toBe(0);
  });
});

describe('subjectOrgId', () => {
  it("is the subject's own org, or null when there is no such subject", async () => {
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'offline', lastSeenAt: null }];
    expect(await subjectOrgId('device_online', SUBJECT)).toBe(ORG);
    h.rows = [];
    expect(await subjectOrgId('device_online', SUBJECT)).toBeNull();
  });
});

describe('loadTriggerSubject — the name the fired post shows (#11675)', () => {
  it('a device is its display name, else its hostname', async () => {
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'online', lastSeenAt: null, displayName: '  ', hostname: 'HL-PARTNER-MBP' }];
    expect((await loadTriggerSubject('device_online', SUBJECT))!.name).toBe('HL-PARTNER-MBP');
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'online', lastSeenAt: null, displayName: 'Partner MacBook', hostname: 'HL-PARTNER-MBP' }];
    expect((await loadTriggerSubject('device_online', SUBJECT))!.name).toBe('Partner MacBook');
  });

  it('a script is "<script> on <device>"; a command "<type> on <device>"; a run "the run on <device>"; never the bare device', async () => {
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: null, exitCode: 0, ...printed(), scriptName: 'Clear temp', displayName: null, hostname: 'FS01' }];
    expect((await loadTriggerSubject('script_finished', SUBJECT))!.name).toBe('Clear temp on FS01');
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: null, exitCode: 0, ...printed(), scriptName: null, displayName: null, hostname: 'FS01' }];
    expect((await loadTriggerSubject('script_finished', SUBJECT))!.name).toBe('the script on FS01');
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: null, exitCode: 0, ...printed(), scriptName: null, displayName: null, hostname: null }];
    expect((await loadTriggerSubject('script_finished', SUBJECT))!.name).toBeNull();
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: null, exitCode: null, ...printed(), type: 'reboot', displayName: null, hostname: 'FS01' }];
    expect((await loadTriggerSubject('command_finished', SUBJECT))!.name).toBe('reboot on FS01');
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', finishedAt: null, displayName: null, hostname: 'FS01' }];
    expect((await loadTriggerSubject('run_settled', SUBJECT))!.name).toBe('the run on FS01');
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: null, status: 'completed', finishedAt: null, displayName: null, hostname: null }];
    expect((await loadTriggerSubject('run_settled', SUBJECT))!.name).toBeNull();
  });
});

// An output can be megabytes and this read runs on every event and tick, so
// the text is cut in SQL. (The statements run against Postgres in the
// integration suite named above.)
describe('loadTriggerSubject — the output read', () => {
  const render = (stream: 'stdout' | 'stderr', end: 'Head' | 'Tail' | 'Chars') => {
    const field = h.fields[`${stream}${end}`] as SQL;
    return new PgDialect().sqlToQuery(field).sql.replace(/\s+/g, ' ');
  };
  const W = OUTPUT_WINDOW_CHARS;

  it("reads the two ends of a script's stdout and stderr, never overlapping, and the length", async () => {
    await loadTriggerSubject('script_finished', SUBJECT);
    for (const column of ['stdout', 'stderr'] as const) {
      const whole = `coalesce("script_executions"."${column}", '')`;
      expect(render(column, 'Head')).toBe(`CASE WHEN true THEN left(${whole}, ${W}) ELSE '' END`);
      expect(render(column, 'Tail')).toBe(`CASE WHEN true THEN right(${whole}, greatest(0, least(${W}, length(${whole}) - ${W}))) ELSE '' END`);
      expect(render(column, 'Chars')).toBe(`length(${whole})`);
    }
  });

  it("reads a command's output only when an AI ran it (its target passed the AI's path rules) and it is not a service list; otherwise the length alone", async () => {
    await loadTriggerSubject('command_finished', SUBJECT);
    for (const column of ['stdout', 'stderr'] as const) {
      for (const end of ['Head', 'Tail'] as const) {
        expect(render(column, end)).toContain(`CASE WHEN ("device_commands"."ai_initiator_kind" IN ('ai_assistant', 'ai_agent') AND "device_commands"."type" <> $1) THEN`);
        expect(render(column, end)).toContain(`"device_commands"."result" ->> '${column}'`);
      }
      expect(render(column, 'Chars')).toBe(`length(coalesce("device_commands"."result" ->> '${column}', ''))`);
    }
  });
});

describe('triggerSubjectScope', () => {
  const subject = (over: Partial<TriggerSubject> = {}): TriggerSubject => ({
    kind: 'script_finished', orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'running', at: null, exitCode: null, output: null, lastSeenAt: null, name: null, ...over,
  });

  // The fire-time re-check used to be org and site only, so a grant revised to
  // drop the read permission still delivered the subject's evidence. Every
  // check, at scheduling and at fire time, now requires it (fail closed).
  it("the kind's read permission must be in the ceiling: without it the subject is outside_ceiling, at scheduling and at fire time", () => {
    expect(triggerSubjectScope(subject(), ceiling())).toBeNull();
    const cases = [
      ['device_online', 'devices:read'],
      ['script_finished', 'scripts:read'],
      ['command_finished', 'devices:read'],
      ['run_settled', 'ai_agents:read'],
    ] as const;
    for (const [kind, needed] of cases) {
      const without = new Set(['devices:read', 'scripts:read', 'ai_agents:read'].filter((p) => p !== needed));
      expect(triggerSubjectScope(subject({ kind }), ceiling({ permissionKeys: without })), kind).toBe('outside_ceiling');
      expect(triggerSubjectScope(subject({ kind }), ceiling({ permissionKeys: new Set([needed]) })), kind).toBeNull();
    }
  });

  it('a met subject under a ceiling without its read permission is gone/outside_ceiling, never met (no evidence)', async () => {
    h.rows = [{ orgId: ORG, partnerId: PARTNER, siteId: SITE, status: 'completed', completedAt: FINISHED, exitCode: 0, ...printed('secret') }];
    expect(await evaluateCheckInTrigger(row('script_finished'), ceiling({ permissionKeys: new Set(['devices:read', 'ai_agents:read']) }), NOW))
      .toEqual({ state: 'gone', reason: 'outside_ceiling' });
  });

  it('an org-scoped grant never reaches another org of its partner', () => {
    expect(triggerSubjectScope(subject(), ceiling({ scopeOrgId: OUTSIDE_ORG, orgIds: new Set([ORG, OUTSIDE_ORG]) }))).toBe('outside_ceiling');
  });
});

describe('evidenceWithin', () => {
  const evidence = { kind: 'script_finished' as const, status: 'completed', at: FINISHED.toISOString(), exitCode: 0, outputHead: 'ok' };

  it("needs the kind's read permission on the subject's org", () => {
    expect(evidenceWithin(ceiling(), { orgId: ORG }, evidence)).toEqual(evidence);
    expect(evidenceWithin(ceiling({ permissionKeys: new Set(['devices:read']) }), { orgId: ORG }, evidence)).toBeNull();
    expect(evidenceWithin(ceiling(), { orgId: OUTSIDE_ORG }, evidence)).toBeNull();
    expect(evidenceWithin(ceiling(), { orgId: ORG }, null)).toBeNull();
  });
});
