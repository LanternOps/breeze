import { describe, expect, it } from 'vitest';
import { AI_OPERATOR_WAIT_REASONS } from '../types/aiOperator';
import { OPERATOR_TASK_SEARCH_MAX, operatorTaskListQuerySchema, taskCheckpointSchema, TASK_CHECKPOINT_VERSION } from './aiOperator';
import * as checkpointArms from './aiOperator';

const DEVICE = '00000000-0000-4000-8000-000000000001';

const baseInput = {
  version: TASK_CHECKPOINT_VERSION,
  recipeInput: { deviceId: DEVICE, serviceName: 'spooler', triggeringAlertId: null },
  criterion: {
    adapter: 'service_running',
    adapterVersion: 1,
    deviceId: DEVICE,
    serviceName: 'spooler',
    alertId: null,
  },
};

describe('taskCheckpointSchema (Recipe Library wave E3)', () => {
  it('carries the wait fields E3 added, and rejects a non-ISO waitUntil', () => {
    const base = taskCheckpointSchema.parse(baseInput);
    expect(base.waitUntil).toBeUndefined();
    expect(base.resumeStepKey).toBeUndefined();

    const withWait = taskCheckpointSchema.parse({
      ...base,
      waitUntil: '2026-10-19T17:00:00.000Z',
      resumeStepKey: 'discover',
    });
    expect(withWait.waitUntil).toBe('2026-10-19T17:00:00.000Z');
    expect(withWait.resumeStepKey).toBe('discover');

    expect(() => taskCheckpointSchema.parse({ ...base, waitUntil: 'friday' })).toThrow();
    expect(() => taskCheckpointSchema.parse({ ...base, resumeStepKey: '' })).toThrow();
  });
});

// ---- R1a-0 Task 1b: per-recipe checkpoint arms (plan Amendment A.4 decision 4) ----

const ALERT = '00000000-0000-4000-8000-0000000000e1';
/** The exact object `admitServiceRecoveryTask` builds (taskService.ts:175-186). */
const admissionShaped = {
  version: TASK_CHECKPOINT_VERSION,
  recipeInput: { deviceId: DEVICE, serviceName: 'Spooler', triggeringAlertId: ALERT, maxRestartAttempts: 1 },
  criterion: {
    adapter: 'service_running', adapterVersion: 1, deviceId: DEVICE, serviceName: 'Spooler',
    freshnessSeconds: 120, alertId: ALERT, resolvableWithoutAlert: false,
  },
  findings: [], satisfiedCriteria: [], unsatisfiedCriteria: ['service_running'],
  mutationAttempts: 0, lastVerification: null, lastOperationKey: null, fixWatchId: null,
};

describe('checkpoint arms (R1a-0 Task 1b)', () => {
  // Read through the namespace so a missing export is a failing assertion,
  // not a module-load error that hides every other case.
  const ns = checkpointArms as unknown as Record<string, any>;

  it('exports the base schema, the service-recovery arm, the snapshot ref and the arm guard', () => {
    expect(ns.taskCheckpointBaseSchema).toBeDefined();
    expect(ns.serviceRecoveryCheckpointSchema).toBeDefined();
    expect(ns.planningSnapshotRefSchema).toBeDefined();
    expect(typeof ns.isServiceRecoveryCheckpoint).toBe('function');
  });

  it('(a) the admission-shaped object parses through the union and is the service-recovery arm', () => {
    const parsed = taskCheckpointSchema.parse(admissionShaped);
    expect(ns.isServiceRecoveryCheckpoint(parsed)).toBe(true);
    expect(ns.serviceRecoveryCheckpointSchema.parse(admissionShaped)).toEqual(parsed);
  });

  it('(b) the service-recovery arm refuses a checkpoint with no criterion', () => {
    const { criterion: _c, ...noCriterion } = admissionShaped;
    expect(ns.serviceRecoveryCheckpointSchema.safeParse(noCriterion).success).toBe(false);
    expect(taskCheckpointSchema.safeParse(noCriterion).success).toBe(false);
  });

  it('(c) a planningSnapshot digest of 63 hex chars is refused; 64 lowercase hex is accepted', () => {
    const stepId = '00000000-0000-4000-8000-0000000000f1';
    const withRef = (ref: unknown) => taskCheckpointSchema.safeParse({ ...admissionShaped, planningSnapshot: ref }).success;
    expect(withRef({ stepId, digest: 'a'.repeat(63) })).toBe(false);
    expect(withRef({ stepId, digest: 'a'.repeat(64) })).toBe(true);
    expect(withRef({ stepId, digest: 'A'.repeat(64) })).toBe(false);
    expect(withRef({ stepId: 'nope', digest: 'a'.repeat(64) })).toBe(false);
    expect(withRef({ stepId, digest: 'a'.repeat(64), extra: 1 })).toBe(false);
  });

  it('(d) a parsed service-recovery checkpoint has NO planningSnapshot and NO dispatchNotBefore key', () => {
    const parsed = taskCheckpointSchema.parse(admissionShaped);
    expect(Object.hasOwn(parsed, 'planningSnapshot')).toBe(false);
    expect(Object.hasOwn(parsed, 'dispatchNotBefore')).toBe(false);
  });

  it('dispatchNotBefore must be ISO-8601', () => {
    expect(taskCheckpointSchema.safeParse({ ...admissionShaped, dispatchNotBefore: 'friday' }).success).toBe(false);
    expect(taskCheckpointSchema.parse({ ...admissionShaped, dispatchNotBefore: '2026-10-23T17:00:00.000Z' }))
      .toMatchObject({ dispatchNotBefore: '2026-10-23T17:00:00.000Z' });
  });

  it('the base schema carries neither version, recipeInput nor criterion, and does carry both new fields', () => {
    const keys = Object.keys(ns.taskCheckpointBaseSchema.shape);
    expect(keys).not.toContain('version');
    expect(keys).not.toContain('recipeInput');
    expect(keys).not.toContain('criterion');
    expect(keys).toEqual(expect.arrayContaining(['planningSnapshot', 'dispatchNotBefore']));
  });

  it("the service-recovery arm keeps today's key order: version, recipeInput, criterion first; new fields last", () => {
    const keys = Object.keys(ns.serviceRecoveryCheckpointSchema.shape);
    expect(keys.slice(0, 3)).toEqual(['version', 'recipeInput', 'criterion']);
    expect(keys.slice(-2)).toEqual(['planningSnapshot', 'dispatchNotBefore']);
  });
});

// ---- R1a Task 2: the identity_offboarding arm and the generalized create-task schema ----

describe('checkpoint arms (R1a Task 2): identity_offboarding', () => {
  const ns = checkpointArms as unknown as Record<string, any>;
  const CONTACT = '00000000-0000-4000-8000-000000000002';
  // Amended 2026-10-18: the shipped schema requires `version: 1` and, for the
  // service-recovery arm, `criterion`.
  const SR_CRITERION = {
    adapter: 'service_running', adapterVersion: 1,
    deviceId: DEVICE, serviceName: 'spooler', alertId: null,
  };

  it('taskCheckpointSchema still parses a service_recovery checkpoint to the SR arm', () => {
    const c = taskCheckpointSchema.parse({
      version: 1,
      recipeInput: { deviceId: DEVICE, serviceName: 'spooler', triggeringAlertId: null },
      criterion: SR_CRITERION,
    });
    expect(ns.isServiceRecoveryCheckpoint(c)).toBe(true);
    expect(ns.isIdentityOffboardingCheckpoint(c)).toBe(false);
    expect(Object.hasOwn(c, 'manualWorkCursor')).toBe(false);
    expect(Object.hasOwn(c, 'planningSnapshot')).toBe(false);
  });

  it('the admission-shaped SR object re-serializes to the same bytes through the two-arm union', () => {
    expect(JSON.stringify(taskCheckpointSchema.parse(admissionShaped)))
      .toBe(JSON.stringify(ns.serviceRecoveryCheckpointSchema.parse(admissionShaped)));
  });

  it('taskCheckpointSchema parses an identity_offboarding checkpoint to the identity arm', () => {
    const c = taskCheckpointSchema.parse({ version: 1, recipeInput: { contactId: CONTACT } });
    expect(ns.isIdentityOffboardingCheckpoint(c)).toBe(true);
    expect(ns.isServiceRecoveryCheckpoint(c)).toBe(false);
    expect((c as any).manualWorkCursor).toBe(0);
    expect(Object.hasOwn(c, 'criterion')).toBe(false);
    expect((c as any).recipeInput.effects.disableAccount).toBe(true);
  });

  it('refuses an identity checkpoint that carries a criterion, and an SR one without', () => {
    expect(() => taskCheckpointSchema.parse({
      version: 1, recipeInput: { contactId: CONTACT }, criterion: SR_CRITERION,
    })).toThrow();
    expect(() => taskCheckpointSchema.parse({
      version: 1, recipeInput: { deviceId: DEVICE, serviceName: 'spooler', triggeringAlertId: null },
    })).toThrow();
  });

  it('the identity arm requires version 1 and bounds manualWorkCursor', () => {
    expect(() => taskCheckpointSchema.parse({ recipeInput: { contactId: CONTACT } })).toThrow();
    expect(() => taskCheckpointSchema.parse({ version: 1, recipeInput: { contactId: CONTACT }, manualWorkCursor: 65 })).toThrow();
    expect(() => taskCheckpointSchema.parse({ version: 1, recipeInput: { contactId: CONTACT }, manualWorkCursor: -1 })).toThrow();
  });

  it('the identity arm is strict: an unknown key is refused', () => {
    expect(() => taskCheckpointSchema.parse({ version: 1, recipeInput: { contactId: CONTACT }, effectCursor: 0 })).toThrow();
  });
});

describe('createOperatorTaskSchema and operatorTaskDraftSchema (R1a Task 2)', () => {
  const ns = checkpointArms as unknown as Record<string, any>;
  const ORG = '00000000-0000-4000-8000-00000000000a';

  it('createOperatorTaskSchema still accepts the shipped service_recovery body', () => {
    expect(() => ns.createOperatorTaskSchema.parse({
      mode: 'live', recipeKey: 'service_recovery', recipeVersion: 1, orgId: ORG,
      deviceId: '00000000-0000-4000-8000-00000000000b',
      inputs: { serviceName: 'spooler' },
      clientIdempotencyKey: 'abcdefgh-1',
    })).not.toThrow();
  });

  it('createOperatorTaskSchema accepts a device-less body and STILL rejects an unknown top-level field', () => {
    expect(() => ns.createOperatorTaskSchema.parse({
      mode: 'live', recipeKey: 'identity_offboarding', recipeVersion: 1, orgId: ORG,
      inputs: { contactId: '00000000-0000-4000-8000-00000000000c' },
      clientIdempotencyKey: 'abcdefgh-2',
    })).not.toThrow();
    expect(() => ns.createOperatorTaskSchema.parse({
      mode: 'live', recipeKey: 'identity_offboarding', recipeVersion: 1, orgId: ORG, inputs: {},
      clientIdempotencyKey: 'abcdefgh-3', agentId: '00000000-0000-4000-8000-00000000000d',
    })).toThrow();
  });

  it('operatorTaskDraftSchema takes no mode and no idempotency key, and is strict', () => {
    const body = { recipeKey: 'identity_offboarding', recipeVersion: 1, orgId: ORG, inputs: { personHint: 'Dana' } };
    expect(ns.operatorTaskDraftSchema.parse(body)).toEqual(body);
    expect(() => ns.operatorTaskDraftSchema.parse({ ...body, mode: 'live' })).toThrow();
    expect(() => ns.operatorTaskDraftSchema.parse({ ...body, clientIdempotencyKey: 'abcdefgh-4' })).toThrow();
  });
});

// ---- R2a Task 2 (W07 Amendment B3): the identity_onboarding arm ----

describe('checkpoint arms (R2a Task 2): identity_onboarding', () => {
  // Through the namespace so a missing export is a failing assertion, not a
  // module-load error that hides every other case.
  const ns = checkpointArms as unknown as Record<string, any>;
  const CONTACT = '00000000-0000-4000-8000-000000000002';
  const SR_CRITERION = {
    adapter: 'service_running', adapterVersion: 1,
    deviceId: DEVICE, serviceName: 'spooler', alertId: null,
  };
  const onboardingInput = {
    displayName: 'Priya Raman',
    m365: { userPrincipalName: 'priya@customer.example', mailNickname: 'priya', usageLocation: 'CA' },
  };
  const onboarding = { version: 1, checkpointKind: 'identity_onboarding', recipeInput: onboardingInput };
  const offboarding = { version: 1, recipeInput: { contactId: CONTACT } };
  const serviceRecovery = {
    version: 1,
    recipeInput: { deviceId: DEVICE, serviceName: 'spooler', triggeringAlertId: null },
    criterion: SR_CRITERION,
  };

  it('exports the arm schema and its guard', () => {
    expect(ns.identityOnboardingCheckpointSchema).toBeDefined();
    expect(typeof ns.isIdentityOnboardingCheckpoint).toBe('function');
  });

  it('an onboarding checkpoint parses on its arm, with the new fields defaulted', () => {
    const c = taskCheckpointSchema.parse(onboarding) as any;
    expect(ns.isIdentityOnboardingCheckpoint(c)).toBe(true);
    expect(c.checkpointKind).toBe('identity_onboarding');
    expect(c.onboardingWorkCursor).toBe(0);
    expect(c.createPlanRevision).toBeNull();
    expect(c.recipeInput.displayName).toBe('Priya Raman');
    expect(c.recipeInput.m365.skuIds).toEqual([]);
    expect(ns.identityOnboardingCheckpointSchema.parse(onboarding)).toEqual(c);
  });

  it('an onboarding checkpoint is accepted by NEITHER the offboarding nor the service-recovery predicate', () => {
    const c = taskCheckpointSchema.parse(onboarding);
    expect(ns.isIdentityOffboardingCheckpoint(c)).toBe(false);
    expect(ns.isServiceRecoveryCheckpoint(c)).toBe(false);
    expect(Object.hasOwn(c, 'manualWorkCursor')).toBe(false);
    expect(Object.hasOwn(c, 'criterion')).toBe(false);
  });

  it('service-recovery and offboarding checkpoints still parse on their own arms and are rejected by the onboarding guard', () => {
    const sr = taskCheckpointSchema.parse(serviceRecovery);
    expect(ns.isServiceRecoveryCheckpoint(sr)).toBe(true);
    expect(ns.isIdentityOnboardingCheckpoint(sr)).toBe(false);
    const off = taskCheckpointSchema.parse(offboarding);
    expect(ns.isIdentityOffboardingCheckpoint(off)).toBe(true);
    expect(ns.isIdentityOnboardingCheckpoint(off)).toBe(false);
    // The admission-shaped SR row keeps its bytes through the three-arm union (1a-3).
    expect(JSON.stringify(taskCheckpointSchema.parse(admissionShaped)))
      .toBe(JSON.stringify(ns.serviceRecoveryCheckpointSchema.parse(admissionShaped)));
  });

  it('checkpointKind is REQUIRED and literal: without it an onboarding input parses on no arm', () => {
    expect(taskCheckpointSchema.safeParse({ version: 1, recipeInput: onboardingInput }).success).toBe(false);
    expect(taskCheckpointSchema.safeParse({ ...onboarding, checkpointKind: 'identity_offboarding' }).success).toBe(false);
    // And an offboarding row cannot be re-labelled onto the onboarding arm.
    expect(taskCheckpointSchema.safeParse({ ...offboarding, checkpointKind: 'identity_onboarding' }).success).toBe(false);
  });

  it('bounds the two new scalars, and the arm is strict', () => {
    expect(taskCheckpointSchema.safeParse({ ...onboarding, onboardingWorkCursor: 65 }).success).toBe(false);
    expect(taskCheckpointSchema.safeParse({ ...onboarding, onboardingWorkCursor: -1 }).success).toBe(false);
    expect(taskCheckpointSchema.safeParse({ ...onboarding, createPlanRevision: -1 }).success).toBe(false);
    expect((taskCheckpointSchema.parse({ ...onboarding, createPlanRevision: 3 }) as any).createPlanRevision).toBe(3);
    // Offboarding's discriminator key and the dropped R2 fields are refused (B3).
    for (const extra of [{ manualWorkCursor: 0 }, { createEffectCursor: 0 }, { accountsStepId: null }, { criterion: SR_CRITERION }]) {
      expect(taskCheckpointSchema.safeParse({ ...onboarding, ...extra }).success).toBe(false);
    }
  });

  it('round-trips: parse(JSON.parse(JSON.stringify(parse(x)))) deep-equals parse(x)', () => {
    for (const x of [
      onboarding,
      { ...onboarding, onboardingWorkCursor: 2, createPlanRevision: 1, resumeStepKey: 'resolve_accounts' },
      { ...onboarding, recipeInput: { ...onboardingInput, m365: { ...onboardingInput.m365, groupIds: [CONTACT, CONTACT] } } },
    ]) {
      const once = taskCheckpointSchema.parse(x);
      const twice = taskCheckpointSchema.parse(JSON.parse(JSON.stringify(once)));
      expect(twice).toEqual(once);
      expect(ns.isIdentityOnboardingCheckpoint(twice)).toBe(true);
    }
  });
});

describe('operatorTaskListQuerySchema: wait reason and search', () => {
  const parse = (query: Record<string, unknown>) => operatorTaskListQuerySchema.safeParse(query);

  it('leaves a query without them as it was', () => {
    expect(operatorTaskListQuerySchema.parse({ state: 'waiting' })).toEqual({ limit: 25, state: 'waiting' });
  });

  it('takes one reason, a comma list and a repeated key, each reason once', () => {
    for (const reason of AI_OPERATOR_WAIT_REASONS) expect(parse({ waitReason: reason }).data?.waitReason).toEqual([reason]);
    expect(parse({ waitReason: 'approval,information' }).data?.waitReason).toEqual(['approval', 'information']);
    expect(parse({ waitReason: ['approval', 'information,approval'] }).data?.waitReason).toEqual(['approval', 'information']);
  });

  it('takes needsPerson as true or not at all', () => {
    expect(parse({}).data?.needsPerson).toBeUndefined();
    expect(parse({ needsPerson: 'true' }).data?.needsPerson).toBe('true');
    for (const needsPerson of ['false', '', '1', 'TRUE']) expect(parse({ needsPerson }).success).toBe(false);
  });

  it.each(['', ',', 'approval,', 'bogus', 'approval,bogus', 'APPROVAL'])('refuses %j as a reason', (waitReason) => {
    expect(parse({ waitReason }).success).toBe(false);
  });

  it('trims a search, and one of spaces only asks for nothing', () => {
    expect(parse({ search: '  spooler ' }).data?.search).toBe('spooler');
    expect(parse({ search: '   ' }).data?.search).toBeUndefined();
    expect(parse({ search: '' }).data?.search).toBeUndefined();
  });

  it('refuses a search that is too long, repeated or holds a character the database has no text for', () => {
    expect(parse({ search: 'x'.repeat(OPERATOR_TASK_SEARCH_MAX) }).success).toBe(true);
    expect(parse({ search: 'x'.repeat(OPERATOR_TASK_SEARCH_MAX + 1) }).success).toBe(false);
    expect(parse({ search: ['a', 'b'] }).success).toBe(false);
    expect(parse({ search: 'a\u0000b' }).success).toBe(false);
  });
});
