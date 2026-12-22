/**
 * #11990: which arguments name a device or a customer, and the literals the
 * subject query shares with modules it must not import.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_APPROVAL_REQUEST_EXPIRED_MESSAGE, AI_APPROVAL_TIMED_OUT_MESSAGE } from '../aiAgent';
import { aiTools } from '../aiTools';
import { PLAN_APPROVAL_TOOL_NAME } from '../approvals/chatPlanApproval';
import { EXPIRED_WITHOUT_ANSWER_MESSAGES, INTENT_EXPIRED_MESSAGE, PLAN_TOOL_NAME, collectNamedTargets } from './subject';

const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const O1 = '33333333-3333-4333-8333-333333333333';

describe('collectNamedTargets', () => {
  it('reads a device id under every argument name a registered tool declares as a device', () => {
    const declared = [...new Set([...aiTools.values()].flatMap((t) => t.deviceArgs ?? []))];
    expect(declared).toEqual(expect.arrayContaining(['deviceId', 'deviceIds', 'device_id', 'targetDevices', 'devices']));
    const missed = declared.filter((name) => !collectNamedTargets({ [name]: name.endsWith('s') ? [D1] : D1 }).deviceIds.includes(D1));
    expect(missed).toEqual([]);
  });

  it('reads nested device lists and target_type/target_ids pairs', () => {
    expect(collectNamedTargets({ target_ids: { siteIds: [O1], deviceIds: [D1, D2] } }).deviceIds).toEqual([D1, D2]);
    expect(collectNamedTargets({ targetType: 'devices', targetIds: [D1] }).deviceIds).toEqual([D1]);
    expect(collectNamedTargets({ level: 'device', targetId: D2 }).deviceIds).toEqual([D2]);
    expect(collectNamedTargets({ targetType: 'site', targetIds: [D1] }).deviceIds).toEqual([]);
  });

  it('reads the customer an argument names, in every spelling', () => {
    for (const args of [{ orgId: O1 }, { org_id: O1 }, { orgIds: [O1] }, { organizationId: O1 },
      { targetType: 'organization', targetId: O1 }]) {
      expect(collectNamedTargets(args).orgIds).toEqual([O1]);
    }
  });

  it('keeps an id once, lower-cased, and offers every other id for lookup', () => {
    const named = collectNamedTargets({ deviceId: D1.toUpperCase(), deviceIds: [D1], ticketId: O1 });
    expect(named.deviceIds).toEqual([D1]);
    expect(named.anyIds).toEqual([D1, O1]);
  });

  it('a device or customer argument that is not an id is marked unreadable, never dropped', () => {
    expect(collectNamedTargets({ deviceIds: ['all'] })).toMatchObject({ deviceIds: [], unreadableDevice: true });
    expect(collectNamedTargets({ orgId: 'Acme' })).toMatchObject({ orgIds: [], unreadableOrg: true });
    expect(collectNamedTargets({ deviceId: null, orgId: '' })).toMatchObject({ unreadableDevice: false, unreadableOrg: false });
  });

  it('never reads an id out of prose', () => {
    expect(collectNamedTargets({ goal: `check ${D1}`, reason: 'device' }).anyIds).toEqual([]);
  });
});

describe('literals shared with modules the job must not import', () => {
  it('the two texts that close an unanswered card', () => {
    expect([...EXPIRED_WITHOUT_ANSWER_MESSAGES].sort())
      .toEqual([AI_APPROVAL_REQUEST_EXPIRED_MESSAGE, AI_APPROVAL_TIMED_OUT_MESSAGE].sort());
  });
  it('the text that closes a Tier 3 call whose approval ran out (a constant aiAgentSdk.ts does not export)', () => {
    const writer = readFileSync(path.join(import.meta.dirname, '..', 'aiAgentSdk.ts'), 'utf8');
    expect(writer).toContain(`  expired: '${INTENT_EXPIRED_MESSAGE}',`);
    expect(writer).toContain('errorMessage: INTENT_NOT_RUN_LEDGER_TEXT[outcome]');
  });
  it('the plan approval tool', () => {
    expect(PLAN_TOOL_NAME).toBe(PLAN_APPROVAL_TOOL_NAME);
  });
  it('subject.ts imports neither of them', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'subject.ts'), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/(aiAgent|aiAgentSdk|aiTools|approvals\/chatPlanApproval)'/);
  });
});
