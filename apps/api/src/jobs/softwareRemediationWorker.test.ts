/**
 * #3543 — defense-in-depth arming gate in the remediation worker.
 *
 * This worker is the last hop before `software_uninstall` commands reach real
 * machines. Before #3543 it uninstalled whatever it was handed: the gate
 * (`enforceMode` + non-audit mode + `remediationOptions.autoUninstall`) existed
 * only in the compliance evaluator that produces automatic jobs, so a stale,
 * replayed or hand-enqueued job could still uninstall software from a policy
 * that had since been disarmed (incident #3381: 259 devices mass-uninstalled).
 *
 * An explicit operator remediation (`trigger: 'manual'`, stamped server-side by
 * the MFA-gated route) is deliberately exempt — `enforceMode`/`autoUninstall`
 * authorise UNATTENDED remediation — but is loudly audited when the policy is
 * unarmed. Anything that is not exactly 'manual' is treated as automatic and
 * gated, so provenance fails closed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { addMock, getJobMock, queueCommandMock, recordDecisionMock, recordPolicyAuditMock } = vi.hoisted(() => ({
  addMock: vi.fn(async (..._args: any[]) => ({ id: 'queued-job-1' })),
  getJobMock: vi.fn(async () => null),
  queueCommandMock: vi.fn(async (..._args: any[]) => ({ id: 'cmd-1' })),
  recordDecisionMock: vi.fn((..._args: any[]) => {}),
  recordPolicyAuditMock: vi.fn(async (..._args: any[]) => {}),
}));

vi.mock('bullmq', () => ({
  Queue: class { add = addMock; getJob = getJobMock; close = vi.fn(); },
  Worker: class { on = vi.fn(); close = vi.fn(); },
  Job: class {},
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../routes/metrics', () => ({ recordSoftwareRemediationDecision: recordDecisionMock }));
vi.mock('../services/commandQueue', () => ({
  queueCommand: queueCommandMock,
  CommandTypes: { SOFTWARE_UNINSTALL: 'software_uninstall' },
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/bullmqUtils', () => ({ isReusableState: vi.fn(() => false) }));
vi.mock('../services/softwarePolicyService', async (orig) => {
  // Keep the REAL arming evaluator — the whole point of the suite is that the
  // gate itself is correct, not that a stubbed gate was consulted. The audit
  // action constants are likewise the REAL ones (#5505 W01's D6 set), so a
  // renamed member fails here rather than silently asserting a stale literal.
  const actual = await orig<typeof import('../services/softwarePolicyService')>();
  // #8959 W4a: the per-rule arming and the rule normalizer are REAL too.
  return {
    evaluateSoftwarePolicyArming: actual.evaluateSoftwarePolicyArming,
    hasArmedRemovalRule: actual.hasArmedRemovalRule,
    matchArmedUninstallViolations: actual.matchArmedUninstallViolations,
    removalRuleOfFinding: actual.removalRuleOfFinding,
    withLiveDenialStart: actual.withLiveDenialStart,
    evaluateSoftwareInventoryDetailed: actual.evaluateSoftwareInventoryDetailed,
    isArmedDenial: actual.isArmedDenial,
    matchesSoftwareRule: actual.matchesSoftwareRule,
    getSoftwareInventoryByDeviceIds: inventoryMock,
    normalizeSoftwarePolicyRules: actual.normalizeSoftwarePolicyRules,
    SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS: actual.SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS,
    recordSoftwarePolicyAudit: recordPolicyAuditMock,
  };
});

// #15436: which policy decides the device now, and what is installed on it now.
const { decidingPolicyMock, inventoryMock } = vi.hoisted(() => ({ decidingPolicyMock: vi.fn(), inventoryMock: vi.fn() }));
vi.mock('../services/featureConfigResolver', async (orig) => ({
  ...(await orig<typeof import('../services/featureConfigResolver')>()),
  resolveSoftwarePolicyForDevice: decidingPolicyMock,
}));

const { resolveTargetMock, hasUnfinishedMock, createPolicyDeploymentMock } = vi.hoisted(() => ({
  resolveTargetMock: vi.fn(),
  hasUnfinishedMock: vi.fn(async () => false),
  createPolicyDeploymentMock: vi.fn(async () => ({ deploymentId: 'dep-1', status: 'pending' as const })),
}));
vi.mock('../services/softwarePolicyInstallRemediation', () => ({
  resolvePolicyInstallTarget: resolveTargetMock,
  hasUnfinishedPolicyOwnedInstall: hasUnfinishedMock,
  hasPolicyOwnedInstallSince: vi.fn(async () => false),
  createPolicyOwnedInstallDeployment: createPolicyDeploymentMock,
}));

const { selectMock, updateMock, insertMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  insertMock: vi.fn(),
}));
vi.mock('../db', () => ({
  db: { select: selectMock, update: updateMock, insert: insertMock },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { isReusableState } from '../services/bullmqUtils';
import { TenantInactiveCommandRefusedError } from '../services/tenantWorkEligibility';
import {
  createSoftwareRemediationWorker,
  processRemediateDevice,
  processRemediateDeviceInstall,
  scheduleSoftwareInstallRemediation,
  scheduleSoftwareRemediation,
} from './softwareRemediationWorker';

const POLICY_ID = 'pol-1';
const DEVICE_ID = 'dev-1';
const ORG_ID = 'org-1';

function chain(result: unknown): any {
  const p: any = Promise.resolve(result);
  for (const m of ['from', 'innerJoin', 'where', 'limit', 'orderBy', 'returning', 'values', 'for']) p[m] = () => p;
  return p;
}

/** Captures the payload passed to `db.update(...).set(...)`. */
let setSpy: ReturnType<typeof vi.fn>;

function policyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: POLICY_ID,
    orgId: ORG_ID,
    partnerId: null,
    name: 'Blocklist policy',
    isActive: true,
    mode: 'blocklist',
    enforceMode: false,
    remediationOptions: null,
    approvalGeneration: 7,
    rules: { software: [{ name: 'Unwanted App' }, { name: 'Other App' }] },
    ...overrides,
  };
}

/** A finding as the compliance pass stores it; `rule` is the blocklist rule that made it. */
function found(name: string, version: string, over: { rule?: Record<string, unknown> | null; vendor?: string; catalogId?: string } = {}) {
  return {
    type: 'unauthorized',
    software: { name, version, vendor: over.vendor ?? null, catalogId: over.catalogId ?? null },
    ...(over.rule === null ? {} : { rule: { name, list: 'software', ...over.rule } }),
  };
}

const ARMED = { enforceMode: true, remediationOptions: { autoUninstall: true } };

const COMPLIANCE_ROW = {
  id: 'cs-1',
  policyId: POLICY_ID,
  deviceId: DEVICE_ID,
  lastRemediationAttempt: null,
  violations: [found('Unwanted App', '1.0')],
  remediationStatus: 'pending',
};

/**
 * Drives db.select() through the worker's fixed call order:
 * policy → device → compliance → in-flight uninstall commands.
 */
function primeDb(policy: unknown, opts: { compliance?: unknown; consumeResult?: unknown[]; deviceOrgId?: string; partnerId?: string; inFlight?: unknown[] } = {}) {
  const results = [
    [policy],
    [{ orgId: opts.deviceOrgId ?? ORG_ID, isEphemeral: false }],
    [opts.compliance ?? COMPLIANCE_ROW],
    ...(opts.partnerId !== undefined ? [[{ partnerId: opts.partnerId }]] : []),
    opts.inFlight ?? [], // readInFlightUninstallKeys
  ];
  let call = 0;
  selectMock.mockImplementation(() => chain(results[Math.min(call++, results.length - 1)]));
  // #3553: db.update() serves BOTH the manual-authorization consume
  // (.set().where().returning() -> consumeResult) and the compliance-status
  // writes (.set().where(), return ignored). An org-scoped policy (the default
  // policyRow) needs no organizations SELECT in the consume path.
  setSpy = vi.fn(() => chain(opts.consumeResult ?? []));
  updateMock.mockImplementation(() => ({ set: setSpy }));
  insertMock.mockImplementation(() => chain([{ id: 'req-1', deviceId: DEVICE_ID }]));
}

function policyAuditActions(): string[] {
  return recordPolicyAuditMock.mock.calls.map((c: any[]) => c[0].action);
}

beforeEach(() => vi.clearAllMocks());

describe('processRemediateDevice — arming gate for automatic jobs (#3543)', () => {
  it('skips an unarmed (detect-only) policy and queues NO uninstall command', async () => {
    primeDb(policyRow({ enforceMode: false }));

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('policy_not_armed');
    expect(policyAuditActions()).toContain('remediation_skipped_unarmed');
    const audit = recordPolicyAuditMock.mock.calls[0]![0] as any;
    expect(audit).toMatchObject({ orgId: ORG_ID, policyId: POLICY_ID, deviceId: DEVICE_ID, actor: 'system' });
    expect(audit.details).toMatchObject({ reason: 'enforce_mode_off', trigger: 'auto' });

    // The refusal must be reflected on the compliance row: leaving it at the
    // enqueue-time 'pending' would later be rewritten to 'completed' by the
    // compliance worker, falsely claiming the uninstall succeeded.
    expect(updateMock).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0]![0];
    expect(written.remediationStatus).toBe('failed');
    expect(written.remediationErrors[0].message).toMatch(/not armed/i);
    expect(written.remediationErrors[0].message).toContain('enforce_mode_off');
    // Crucially it must NOT be left pending, and must not be flipped to in_progress.
    expect(written.remediationStatus).not.toBe('pending');
    expect(written.remediationStatus).not.toBe('in_progress');
  });

  it('skips when enforceMode is on but autoUninstall is not armed', async () => {
    primeDb(policyRow({ enforceMode: true, remediationOptions: { autoUninstall: false } }));

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect((recordPolicyAuditMock.mock.calls[0]![0] as any).details.reason).toBe('auto_uninstall_off');
  });

  it('skips an audit-mode policy even when otherwise armed', async () => {
    primeDb(policyRow({ mode: 'audit', ...ARMED }));

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(queueCommandMock).not.toHaveBeenCalled();
    expect((recordPolicyAuditMock.mock.calls[0]![0] as any).details.reason).toBe('audit_mode');
  });

  it('treats a job with NO trigger field (enqueued before #3543) as automatic and gates it', async () => {
    primeDb(policyRow({ enforceMode: false }));

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID });

    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('policy_not_armed');
  });

  it('does not accept a forged/unknown trigger value as a manual override', async () => {
    for (const forged of ['Manual', 'MANUAL', 'manual ', 'user', true, 1, null]) {
      vi.clearAllMocks();
      primeDb(policyRow({ enforceMode: false }));

      await processRemediateDevice({
        type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: forged as any,
      });

      expect(queueCommandMock, `trigger ${String(forged)} must not bypass the gate`).not.toHaveBeenCalled();
    }
  });

  it('proceeds normally for an armed policy (no regression)', async () => {
    primeDb(policyRow(ARMED));

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result.commandsQueued).toBe(1);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    expect(queueCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'software_uninstall',
      expect.objectContaining({ name: 'Unwanted App', policyId: POLICY_ID, source: 'software_policy' }),
      undefined, expect.objectContaining({ submittedOrgId: ORG_ID }),
    );
    expect(policyAuditActions()).toContain('remediation_queued');
    expect(policyAuditActions()).not.toContain('remediation_skipped_unarmed');
  });
});

describe('processRemediateDevice — tenant that is not active', () => {
  it('records the skip on the status row without a failed audit row, and stops at the first refusal', async () => {
    primeDb(policyRow(ARMED), {
      compliance: {
        ...COMPLIANCE_ROW,
        violations: [
          found('Unwanted App', '1.0'),
          found('Other App', '2.0'),
        ],
      },
    });
    queueCommandMock.mockRejectedValueOnce(new TenantInactiveCommandRefusedError(DEVICE_ID, 'software_uninstall'));
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

      expect(result).toMatchObject({ commandsQueued: 0, errors: 0 });
      expect(queueCommandMock).toHaveBeenCalledTimes(1);
      expect(policyAuditActions()).toEqual([]);
      expect(recordDecisionMock).toHaveBeenCalledWith('tenant_inactive');
      expect(recordDecisionMock).not.toHaveBeenCalledWith('command_failed');
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({
        remediationStatus: 'failed',
        remediationErrors: [{ message: 'Remediation skipped: organization or partner is not active.' }],
      }));
    } finally {
      debug.mockRestore();
    }
  });

  it('leaves the row pending, as before, when an earlier uninstall is still in flight', async () => {
    primeDb(policyRow(ARMED), {
      compliance: {
        ...COMPLIANCE_ROW,
        violations: [
          found('Unwanted App', '1.0'),
          found('Other App', '2.0'),
        ],
      },
      inFlight: [{ payload: { name: 'Unwanted App', version: '1.0', policyId: POLICY_ID, complianceStatusId: 'cs-1' } }],
    });
    queueCommandMock.mockRejectedValueOnce(new TenantInactiveCommandRefusedError(DEVICE_ID, 'software_uninstall'));
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

      expect(result).toMatchObject({ commandsQueued: 0, errors: 0 });
      expect(queueCommandMock).toHaveBeenCalledTimes(1);
      expect(setSpy).not.toHaveBeenCalledWith(expect.objectContaining({ remediationStatus: 'failed' }));
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ remediationStatus: 'pending', remediationErrors: null }));
      expect(policyAuditActions()).not.toContain('remediation_failed');
      expect(recordDecisionMock).toHaveBeenCalledWith('tenant_inactive');
      expect(recordDecisionMock).not.toHaveBeenCalledWith('command_failed');
    } finally {
      debug.mockRestore();
    }
  });

  it('a different queue failure is still a failed remediation with its audit row', async () => {
    primeDb(policyRow(ARMED));
    queueCommandMock.mockRejectedValueOnce(new Error('insert failed'));

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result).toMatchObject({ commandsQueued: 0, errors: 1 });
    expect(policyAuditActions()).toEqual(['remediation_failed']);
    expect(recordDecisionMock).toHaveBeenCalledWith('command_failed');
  });
});

describe('processRemediateDevice — current device ownership (#5567)', () => {
  it.each(['auto', 'manual'] as const)('refuses a moved device for a %s job even when the old policy is armed', async (trigger) => {
    primeDb(policyRow(ARMED), { deviceOrgId: 'org-new' });

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger,
    });

    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ commandsQueued: 0, errors: 1 });
    expect(setSpy).toHaveBeenCalledWith({
      remediationStatus: 'failed',
      remediationErrors: [{ message: 'device_org_changed' }],
    });
    expect(recordPolicyAuditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID,
      action: 'remediation_failed',
      details: expect.objectContaining({ reason: 'device_org_changed' }),
    }));
  });

  it('preserves automatic remediation for a device still owned by a partner-wide policy', async () => {
    primeDb(policyRow({ ...ARMED, orgId: null, partnerId: 'partner-1' }), { partnerId: 'partner-1' });

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto',
    });

    expect(result.commandsQueued).toBe(1);
    expect(queueCommandMock).toHaveBeenCalledWith(
      DEVICE_ID, 'software_uninstall', expect.any(Object), undefined, expect.objectContaining({ submittedOrgId: ORG_ID }),
    );
  });

  it('refuses a device moved outside the partner-wide policy owner', async () => {
    primeDb(policyRow({ ...ARMED, orgId: null, partnerId: 'partner-1' }), { partnerId: 'partner-new' });

    await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto',
    });

    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({
      remediationStatus: 'failed', remediationErrors: [{ message: 'device_org_changed' }],
    }));
  });
});

describe('processRemediateDevice — explicit manual remediation (#3543, verified #3553)', () => {
  // The consume returns the TRUSTED requester from the row (#3553); the audit
  // actor comes from here, not job data.
  const AUTHORIZED = { consumeResult: [{ requestedByUserId: 'admin-9' }] };

  it('overrides an unarmed (enforce-off) policy when the manual claim has a valid authorization record, auditing the TRUSTED requester (not job data)', async () => {
    // Record says admin-9; job data claims a forged requester. The audit must use
    // the record's value (#3553 finding 3).
    primeDb(policyRow({ enforceMode: false }), { consumeResult: [{ requestedByUserId: 'admin-9' }] });

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'forged-attacker', manualRequestId: 'req-1',
    });

    expect(result.commandsQueued).toBe(1);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    expect(recordDecisionMock).toHaveBeenCalledWith('manual_override');

    const override = recordPolicyAuditMock.mock.calls
      .map((c: any[]) => c[0])
      .find((a: any) => a.action === 'remediation_manual_override');
    expect(override).toBeDefined();
    // Trusted requester from the row, NOT the forged job-data field.
    expect(override).toMatchObject({ actor: 'user', actorId: 'admin-9', policyId: POLICY_ID, deviceId: DEVICE_ID });
    expect(override.details).toMatchObject({ reason: 'enforce_mode_off' });
  });

  // #3553 finding 2: a verified manual action bypasses the auto-cooldown — a
  // deliberate override must not be silently deferred (and its single-use token
  // must not be burned by a cooldown skip).
  it('bypasses the cooldown for a verified manual override', async () => {
    primeDb(policyRow({ enforceMode: false }), {
      compliance: { ...COMPLIANCE_ROW, lastRemediationAttempt: new Date() }, // within cooldown
      consumeResult: [{ requestedByUserId: 'admin-9' }],
    });

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'admin-9', manualRequestId: 'req-1',
    });

    expect(result.commandsQueued).toBe(1);
    expect(recordDecisionMock).not.toHaveBeenCalledWith('cooldown');
  });

  // The uninstall row carries the requester from the consumed authorization
  // record, so the claim's requester check applies to it.
  it('queues a verified manual uninstall under the requester from the authorization record', async () => {
    primeDb(policyRow(ARMED), { consumeResult: [{ requestedByUserId: 'admin-9' }] });

    await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'forged-requester', manualRequestId: 'req-1',
    });

    expect(queueCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'software_uninstall',
      expect.objectContaining({ name: 'Unwanted App', policyId: POLICY_ID }),
      'admin-9',
      expect.objectContaining({ submittedOrgId: ORG_ID }),
    );
  });

  it('queues an unverified manual claim (downgraded to auto) with no requester', async () => {
    primeDb(policyRow(ARMED));

    await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'forged-requester',
    });

    expect(queueCommandMock).toHaveBeenCalledWith(
      DEVICE_ID, 'software_uninstall', expect.anything(), undefined, expect.objectContaining({ submittedOrgId: ORG_ID }),
    );
  });

  it('does not record a manual_override when the policy is armed anyway', async () => {
    primeDb(policyRow(ARMED), AUTHORIZED);

    await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'admin-9', manualRequestId: 'req-1',
    });

    expect(policyAuditActions()).not.toContain('remediation_manual_override');
    expect(recordDecisionMock).not.toHaveBeenCalledWith('manual_override');
  });

  // #3553: a forged `trigger:'manual'` (no authorization record) must NOT skip
  // the arming gate — it is downgraded to `auto` and refused on an unarmed policy.
  it('downgrades an UNVERIFIED manual claim (no authorization record) to auto and refuses on an unarmed policy', async () => {
    primeDb(policyRow({ enforceMode: false }));

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'attacker', /* no manualRequestId */
    });

    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).not.toHaveBeenCalledWith('manual_override');
    expect(recordDecisionMock).toHaveBeenCalledWith('policy_not_armed');
  });

  // #3553: a record that fails to consume (already used / expired / foreign /
  // device moved out of policy scope) is not authorization either.
  it('downgrades a manual claim whose record does not consume to auto (refused on an unarmed policy)', async () => {
    primeDb(policyRow({ enforceMode: false }), { consumeResult: [] });

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      // Well-formed but nonexistent UUID (real Postgres would 22P02 on a
      // malformed one); the consume returns no row -> downgrade to auto.
      trigger: 'manual', requestedByUserId: 'admin-9', manualRequestId: '00000000-0000-4000-8000-000000000000',
    });

    expect(result.commandsQueued).toBe(0);
    expect(recordDecisionMock).not.toHaveBeenCalledWith('manual_override');
    expect(recordDecisionMock).toHaveBeenCalledWith('policy_not_armed');
  });

  // #3553: manual NEVER overrides audit_mode, even with a valid record — a policy
  // flipped to audit mode after authorization must not be bypassed.
  it('never overrides audit_mode, even with a valid authorization record', async () => {
    primeDb(policyRow({ mode: 'audit' }), AUTHORIZED);

    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'admin-9', manualRequestId: 'req-1',
    });

    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).not.toHaveBeenCalledWith('manual_override');
  });
});

describe('processRemediateDevice: delivery window and dispatch-time stamp (#14640 W1)', () => {
  afterEach(() => vi.useRealTimers());

  it('queues each uninstall with deliverBy equal to deliverByFor(standard)', async () => {
    const now = new Date('2026-12-20T10:00:00.000Z');
    vi.useFakeTimers({ now, toFake: ['Date'] });
    primeDb(policyRow(ARMED), {
      compliance: {
        ...COMPLIANCE_ROW,
        violations: [
          found('Unwanted App', '1.0'),
          found('Other App', '2.0'),
        ],
      },
    });

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(queueCommandMock).toHaveBeenCalledTimes(2);
    // The standard offline window (168 h by default), the one a device-tab
    // uninstall gets, not the legacy 30-minute execution clock.
    const expected = new Date(now.getTime() + 168 * 60 * 60 * 1000);
    for (const call of queueCommandMock.mock.calls) {
      expect(call[4]).toEqual({ submittedOrgId: ORG_ID, deliverBy: expected });
    }
  });

  it('writes lastRemediationAttempt when a command is queued, not when the job starts', async () => {
    primeDb(policyRow(ARMED));

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    const writes = setSpy.mock.calls.map((call: any[]) => call[0]);
    const started = writes.find((write: any) => write.remediationStatus === 'in_progress');
    expect(started).toBeDefined();
    expect(started).not.toHaveProperty('lastRemediationAttempt');
    const finished = writes[writes.length - 1];
    expect(finished.remediationStatus).toBe('pending');
    expect(finished.lastRemediationAttempt).toBeInstanceOf(Date);
  });

  it('an auto job that finds the cooldown active does not leave the row pending', async () => {
    primeDb(policyRow(ARMED), {
      compliance: { ...COMPLIANCE_ROW, remediationStatus: 'pending', lastRemediationAttempt: new Date() },
    });

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('cooldown');
    // `pending` reads as "in progress" to the compliance pass, which would never
    // queue this device again; nothing is in flight, so the row says so.
    const written = setSpy.mock.calls[0]![0];
    expect(written.remediationStatus).not.toBe('pending');
    expect(written.remediationStatus).toBe('none');
    expect(written.remediationErrors[0].message).toMatch(/cooldown active until/i);
  });
});

/** Every Date and every literal SQL text inside a drizzle condition (cycle-safe). */
function walkCondition(value: unknown, seen = new Set<unknown>()): { dates: Date[]; text: string } {
  const out = { dates: [] as Date[], text: '' };
  const visit = (node: unknown) => {
    if (node === null || node === undefined) return;
    if (node instanceof Date) { out.dates.push(node); return; }
    if (typeof node === 'string') { out.text += node; return; }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    // Columns and tables point back at their table; their names are not the condition.
    if ((node as { constructor?: { name?: string } }).constructor?.name?.startsWith('Pg')) return;
    for (const child of Object.values(node as Record<string, unknown>)) visit(child);
  };
  visit(value);
  return out;
}

describe('processRemediateDevice: attempt counter and one in-flight uninstall per title (#14640 W1)', () => {
  it('increments uninstall_remediation_attempts on each auto queue, in SQL', async () => {
    primeDb(policyRow(ARMED));

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.remediationStatus).toBe('pending');
    expect(finished.uninstallRemediationAttempts).toBeDefined();
    expect(typeof finished.uninstallRemediationAttempts).not.toBe('number');
    expect(walkCondition(finished.uninstallRemediationAttempts).text).toContain('+ 1');
  });

  it('a dispatch that fails to queue is stamped and counted, so a persistent failure reaches the limit', async () => {
    primeDb(policyRow(ARMED));
    queueCommandMock.mockRejectedValueOnce(new Error('insert failed'));

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.remediationStatus).toBe('failed');
    expect(finished.lastRemediationAttempt).toBeInstanceOf(Date);
    expect(walkCondition(finished.uninstallRemediationAttempts).text).toContain('+ 1');
  });

  it('a job that throws after it started is stamped and counted on its failed row', async () => {
    primeDb(policyRow(ARMED));
    // The in-flight read (the fourth select) fails.
    const prime = selectMock.getMockImplementation()!;
    let call = 0;
    selectMock.mockImplementation((...args: unknown[]) => {
      call += 1;
      if (call === 4) throw new Error('in-flight read failed');
      return prime(...(args as []));
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(processRemediateDevice({
        type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto',
      })).rejects.toThrow('in-flight read failed');
    } finally {
      err.mockRestore();
    }

    const failed = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(failed.remediationStatus).toBe('failed');
    expect(failed.lastRemediationAttempt).toBeInstanceOf(Date);
    expect(walkCondition(failed.uninstallRemediationAttempts).text).toContain('+ 1');
  });

  it('with one title in flight from this policy and another from the device tab, the row waits as pending', async () => {
    primeDb(policyRow(ARMED), {
      compliance: {
        ...COMPLIANCE_ROW,
        violations: [
          found('Unwanted App', '1.0'),
          found('Other App', '2.0'),
        ],
      },
      inFlight: [
        { payload: { name: 'Unwanted App', version: '1.0', policyId: POLICY_ID, complianceStatusId: 'cs-1' } },
        { payload: { name: 'Other App', version: '2.0', source: 'device_software_tab' } },
      ],
    });

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(queueCommandMock).not.toHaveBeenCalled();
    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.remediationStatus).toBe('pending');
    expect(finished.remediationErrors).toBeNull();
    expect(finished).not.toHaveProperty('uninstallRemediationAttempts');
  });

  it('with one title queued now and another in flight from the device tab, the row is pending and counted', async () => {
    primeDb(policyRow(ARMED), {
      compliance: {
        ...COMPLIANCE_ROW,
        violations: [
          found('Unwanted App', '1.0'),
          found('Other App', '2.0'),
        ],
      },
      inFlight: [{ payload: { name: 'Other App', version: '2.0', source: 'device_software_tab' } }],
    });

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.remediationStatus).toBe('pending');
    expect(walkCondition(finished.uninstallRemediationAttempts).text).toContain('+ 1');
  });

  it('does not count an auto job that queued nothing', async () => {
    primeDb(policyRow(ARMED), { inFlight: [{ payload: { name: 'Unwanted App', version: '1.0', policyId: POLICY_ID, complianceStatusId: 'cs-1' } }] });

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(queueCommandMock).not.toHaveBeenCalled();
    for (const call of setSpy.mock.calls) expect(call[0]).not.toHaveProperty('uninstallRemediationAttempts');
  });

  it('a verified manual retry resets the counter', async () => {
    primeDb(policyRow({ enforceMode: false }), { consumeResult: [{ requestedByUserId: 'admin-9' }] });

    await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'manual', manualRequestId: 'req-1',
    });

    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.uninstallRemediationAttempts).toBe(0);
  });

  it('dedupes against a pending device-tab uninstall of the same name and version', async () => {
    primeDb(policyRow(ARMED), {
      inFlight: [{ payload: { name: 'unwanted app ', version: '1.0', source: 'device_software_tab' } }],
    });

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('command_deduped');
    // Not `pending`: the device-tab command is not this row's, so its result
    // never settles the row. The next pass after the cooldown looks again.
    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.remediationStatus).toBe('none');
    expect(finished.lastRemediationAttempt).toBeInstanceOf(Date);
  });

  it('stays pending when the in-flight uninstall is this policy\'s own', async () => {
    primeDb(policyRow(ARMED), { inFlight: [{ payload: { name: 'Unwanted App', version: '1.0', policyId: POLICY_ID, complianceStatusId: 'cs-1' } }] });

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    const finished = setSpy.mock.calls[setSpy.mock.calls.length - 1]![0];
    expect(finished.remediationStatus).toBe('pending');
  });

  it('a removal that carries this policy but names no row is not its own: the row is not left pending (#14841)', async () => {
    primeDb(policyRow(ARMED), { inFlight: [{ payload: { name: 'Unwanted App', version: '1.0', policyId: POLICY_ID, removalRunId: 'run-1', source: 'software_inventory' } }] });
    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(setSpy.mock.calls[setSpy.mock.calls.length - 1]![0].remediationStatus).toBe('none');
  });

  it('does not dedupe a different version', async () => {
    primeDb(policyRow(ARMED), {
      inFlight: [{ payload: { name: 'Unwanted App', version: '0.9', source: 'device_software_tab' } }],
    });

    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    expect(result.commandsQueued).toBe(1);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  it('dedupes against a pending command created 30 hours ago: the lookback covers the delivery window, from any source', async () => {
    primeDb(policyRow(ARMED));
    const wheres: unknown[] = [];
    const prime = selectMock.getMockImplementation()!;
    selectMock.mockImplementation((...args: unknown[]) => {
      const inner = prime(...(args as [])) as any;
      const whereOf = inner.where;
      inner.from = () => inner;
      inner.where = (condition: unknown) => { wheres.push(condition); return whereOf(condition); };
      return inner;
    });

    await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });

    // The in-flight read is the one that names software_uninstall.
    const inFlight = wheres.map((condition) => walkCondition(condition)).find((walk) => walk.text.includes("('pending', 'sent')"));
    expect(inFlight).toBeDefined();
    const cutoff = inFlight!.dates[0]!;
    expect(Date.now() - cutoff.getTime()).toBeGreaterThan(30 * 60 * 60 * 1000);
    // Standard window (168 h) plus the 30-minute uninstall execution timeout.
    expect(Date.now() - cutoff.getTime()).toBeGreaterThanOrEqual((168 * 60 + 30) * 60 * 1000 - 5_000);
    // No policyId filter: a command from any source counts.
    expect(inFlight!.text).not.toContain('policyId');
  });
});

describe('scheduleSoftwareRemediation — trigger propagation (#3543)', () => {
  it('defaults to the gated automatic trigger when the caller passes no options', async () => {
    await scheduleSoftwareRemediation(POLICY_ID, [DEVICE_ID]);

    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0]![1]).toMatchObject({ trigger: 'auto', requestedByUserId: null });
  });

  it('propagates an explicit manual trigger + its authorization id, keyed on a manual-specific job id', async () => {
    // createManualRemediationAuthorizations: policy tenancy -> devices -> insert.
    const selectResults = [
      [{ orgId: ORG_ID, partnerId: null }],
      [{ id: DEVICE_ID, orgId: ORG_ID }],
    ];
    let call = 0;
    selectMock.mockImplementation(() => chain(selectResults[Math.min(call++, selectResults.length - 1)]));
    insertMock.mockImplementation(() => chain([{ id: 'req-77', deviceId: DEVICE_ID }]));

    await scheduleSoftwareRemediation(POLICY_ID, [DEVICE_ID], { trigger: 'manual', requestedByUserId: 'admin-9', titles: new Map() });

    expect(addMock.mock.calls[0]![1]).toMatchObject({
      trigger: 'manual',
      requestedByUserId: 'admin-9',
      manualRequestId: 'req-77',
    });
    // Manual jobs key on the authorization id, not (policy, device) — no auto dedup.
    expect(addMock.mock.calls[0]![2]).toMatchObject({ jobId: 'software-remediation-manual-req-77' });
  });

  it('never stamps a requester onto an automatic job', async () => {
    await scheduleSoftwareRemediation(POLICY_ID, [DEVICE_ID], { trigger: 'auto', requestedByUserId: 'admin-9' });

    expect(addMock.mock.calls[0]![1]).toMatchObject({ trigger: 'auto', requestedByUserId: null });
  });
});

describe('scheduleSoftwareInstallRemediation (feature #5505 W02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getJobMock.mockResolvedValue(null);
    vi.mocked(isReusableState).mockReturnValue(false);
  });

  it('enqueues one job per target with the full payload and returns the enqueued deviceIds', async () => {
    const enqueued = await scheduleSoftwareInstallRemediation(
      'policy-1',
      [
        { deviceId: 'device-1', catalogIds: ['catalog-abc'], attempt: 1 },
        { deviceId: 'device-2', catalogIds: ['catalog-abc', 'catalog-def'], attempt: 2 },
      ],
      7,
      new Date('2026-01-01T00:00:00.000Z'),
    );

    expect(enqueued).toEqual(['device-1', 'device-2']);
    expect(addMock).toHaveBeenCalledTimes(2);
    expect(addMock.mock.calls[1]![0]).toBe('install-remediate-device');
    expect(addMock.mock.calls[1]![1]).toEqual({
      type: 'install-remediate-device',
      policyId: 'policy-1',
      deviceId: 'device-2',
      catalogIds: ['catalog-abc', 'catalog-def'],
      generation: 7,
      attempt: 2,
      checkedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  /**
   * The reason this is a sibling type and not a widened RemediateDeviceJobData:
   * a device may legitimately be queued for BOTH verbs in one compliance pass
   * (spec §2), and a shared jobId would make one silently dedupe into the other.
   */
  it('uses a jobId namespace disjoint from the uninstall path', async () => {
    await scheduleSoftwareInstallRemediation(
      'policy-1',
      [{ deviceId: 'device-1', catalogIds: ['catalog-abc'], attempt: 1 }],
      1,
      new Date('2026-01-01T00:00:00.000Z'),
    );

    const installJobId = (addMock.mock.calls[0]![2] as { jobId: string }).jobId;
    expect(installJobId).toBe('software-install-remediation-policy-1-device-1');
    expect(installJobId).not.toBe('software-remediation-policy-1-device-1');
  });

  it('dedupes against a reusable in-flight job instead of enqueuing a second', async () => {
    getJobMock.mockResolvedValue({ getState: async () => 'waiting', remove: vi.fn() } as never);
    vi.mocked(isReusableState).mockReturnValue(true);

    const enqueued = await scheduleSoftwareInstallRemediation(
      'policy-1',
      [{ deviceId: 'device-1', catalogIds: ['catalog-abc'], attempt: 1 }],
      1,
      new Date('2026-01-01T00:00:00.000Z'),
    );

    expect(enqueued).toEqual([]);
    expect(addMock).not.toHaveBeenCalled();
  });

  it('refuses a target with no usable catalogIds rather than shipping an empty payload', async () => {
    const enqueued = await scheduleSoftwareInstallRemediation(
      'policy-1',
      [
        { deviceId: 'device-1', catalogIds: [], attempt: 1 },
        { deviceId: 'device-2', catalogIds: ['  '], attempt: 1 },
        { deviceId: '', catalogIds: ['catalog-abc'], attempt: 1 },
      ],
      1,
      new Date('2026-01-01T00:00:00.000Z'),
    );

    expect(enqueued).toEqual([]);
    expect(addMock).not.toHaveBeenCalled();
  });

  it('deduplicates repeated deviceIds and repeated catalogIds', async () => {
    const enqueued = await scheduleSoftwareInstallRemediation(
      'policy-1',
      [
        { deviceId: 'device-1', catalogIds: ['catalog-abc', 'catalog-abc'], attempt: 1 },
        { deviceId: 'device-1', catalogIds: ['catalog-def'], attempt: 1 },
      ],
      1,
      new Date('2026-01-01T00:00:00.000Z'),
    );

    expect(enqueued).toEqual(['device-1']);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect((addMock.mock.calls[0]![1] as { catalogIds: string[] }).catalogIds).toEqual(['catalog-abc']);
  });
});

/**
 * #5505 W03 — processRemediateDeviceInstall.
 *
 * W02 (#5917) landed a RICHER payload than W03's plan anticipated:
 * `{ policyId, deviceId, catalogIds, generation, attempt }` rather than
 * `{ policyId, deviceId }`. The catalogIds are already derived from the
 * device's `missing` violations and deduped by the producer, and `generation`
 * carries an explicit W03 obligation ("W03 re-reads the policy and skips a job
 * whose premise was edited away").
 *
 * The processor therefore does NOT simply trust `data.catalogIds`. BullMQ
 * payloads live in Redis and carry no authentication of their own (the same
 * reasoning as `readTrigger`), so a forged or replayed job could name an
 * in-tenant catalog item the policy never asked for. The processor intersects
 * the payload with the catalogIds the compliance row says are STILL missing —
 * which simultaneously closes that gap and makes a stale job install only what
 * the policy currently still wants.
 */
describe('processRemediateDeviceInstall — #5505 W03', () => {
  const INSTALL_ARMED = {
    enforceMode: true,
    remediationOptions: { autoUninstall: false, autoInstall: true },
  };

  const MISSING_COMPLIANCE = {
    id: 'cs-1',
    policyId: POLICY_ID,
    deviceId: DEVICE_ID,
    lastInstallRemediationAttempt: null,
    violations: [{ type: 'missing', rule: { name: 'Chrome', catalogId: 'cat-1' }, severity: 'high' }],
    installRemediationStatus: 'pending',
    lastChecked: new Date('2026-01-01T00:00:00.000Z'),
  };

  function installJob(overrides: Record<string, unknown> = {}) {
    return {
      type: 'install-remediate-device' as const,
      policyId: POLICY_ID,
      deviceId: DEVICE_ID,
      catalogIds: ['cat-1'],
      generation: 7,
      attempt: 1,
      ...overrides,
    };
  }

  /** db.select() order for the install processor: policy -> device -> compliance. */
  function primeInstallDb(
    policy: unknown,
    compliance: unknown = MISSING_COMPLIANCE,
    opts: { deviceOrgId?: string; organization?: { partnerId: string } | null } = {},
  ) {
    const results = [
      policy === null ? [] : [policy],
      [{ orgId: opts.deviceOrgId ?? ORG_ID, osType: 'windows', isEphemeral: false }],
      [compliance],
      ...(opts.organization !== undefined ? [opts.organization ? [opts.organization] : []] : []),
    ];
    let call = 0;
    selectMock.mockImplementation(() => chain(results[Math.min(call++, results.length - 1)]));
    setSpy = vi.fn(() => chain([]));
    updateMock.mockImplementation(() => ({ set: setSpy }));
  }

  beforeEach(() => {
    hasUnfinishedMock.mockResolvedValue(false);
    resolveTargetMock.mockResolvedValue({
      ok: true,
      target: { kind: 'install_method', catalogId: 'cat-1', installMethodId: 'im-1' },
    });
    createPolicyDeploymentMock.mockResolvedValue({ deploymentId: 'dep-1', status: 'pending' });
  });

  describe('#7347 — pushes only after the remediation transaction commits', () => {
    // `depth`: the ambient context. `open`: uncommitted transactions.
    // `failCommit`: the outermost transaction throws after `fn` settles.
    const tx = { depth: 0, open: 0, failCommit: false };
    const events: Array<{ event: string; depth: number; open: number }> = [];
    const deliverMock = vi.fn(async () => {
      events.push({ event: 'deliver', depth: tx.depth, open: tx.open });
      return { deliveredDeviceIds: [DEVICE_ID] };
    });

    beforeEach(async () => {
      tx.depth = 0;
      tx.open = 0;
      tx.failCommit = false;
      events.length = 0;
      deliverMock.mockClear();
      const { withSystemDbAccessContext } = await import('../db');
      vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => Promise<unknown>) => {
        const opens = tx.depth === 0;
        tx.depth += 1;
        if (opens) tx.open += 1;
        try {
          const result = await fn();
          if (opens && tx.failCommit) throw new Error('commit failed');
          return result;
        } finally {
          tx.depth -= 1;
          if (opens) tx.open -= 1;
        }
      });
      createPolicyDeploymentMock.mockImplementation(async () => {
        events.push({ event: 'deployment_created', depth: tx.depth, open: tx.open });
        return { deploymentId: 'dep-1', status: 'pending' as const, deliver: deliverMock } as any;
      });
    });

    afterEach(async () => {
      const { withSystemDbAccessContext } = await import('../db');
      vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => Promise<unknown>) => fn());
    });

    it('creates the deployment inside the transaction and delivers after it commits', async () => {
      primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

      const result = await processRemediateDeviceInstall(installJob());

      expect(result).toEqual({ policyId: POLICY_ID, deviceId: DEVICE_ID, deploymentsCreated: 1, skipped: 0, errors: 0 });
      const created = events.find((e) => e.event === 'deployment_created');
      const delivered = events.find((e) => e.event === 'deliver');
      expect(created).toMatchObject({ open: 1 });
      expect(delivered).toMatchObject({ depth: 0, open: 0 });
      expect(events.indexOf(delivered!)).toBeGreaterThan(events.indexOf(created!));
    });

    it('the BullMQ processor runs it with no enclosing transaction', async () => {
      const captured: Array<(job: any) => Promise<unknown>> = [];
      const bullmq = await import('bullmq');
      const OriginalWorker = (bullmq as any).Worker;
      (bullmq as any).Worker = class {
        constructor(_name: string, processor: (job: any) => Promise<unknown>) {
          captured.push(processor);
        }
        on = vi.fn();
        close = vi.fn();
      };
      createSoftwareRemediationWorker();
      (bullmq as any).Worker = OriginalWorker;
      primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

      await captured[0]!({ data: installJob() });

      expect(events.find((e) => e.event === 'deliver')).toMatchObject({ depth: 0, open: 0 });
    });

    it('a transaction that rolls back delivers nothing', async () => {
      primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));
      tx.failCommit = true;

      await expect(processRemediateDeviceInstall(installJob())).rejects.toThrow('commit failed');

      expect(createPolicyDeploymentMock).toHaveBeenCalledTimes(1);
      expect(deliverMock).not.toHaveBeenCalled();
    });
  });

  it('creates a policy-owned deployment for an armed policy and a missing violation', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(1);
    expect(createPolicyDeploymentMock).toHaveBeenCalledWith(
      expect.objectContaining({ policyId: POLICY_ID, deviceId: DEVICE_ID, orgId: ORG_ID })
    );
    expect(policyAuditActions()).toContain('install_queued');
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('pending');
  });

  it.each([
    ['organization-owned', { orgId: ORG_ID, partnerId: null }, undefined],
    ['partner-owned', { orgId: null, partnerId: 'partner-1' }, { partnerId: 'partner-2' }],
    ['partner-owned with missing organization', { orgId: null, partnerId: 'partner-1' }, null],
  ])('refuses a moved device for a %s install policy before dispatch', async (_name, owner, organization) => {
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED, ...owner }), MISSING_COMPLIANCE, {
      deviceOrgId: 'org-moved', organization,
    });

    const result = await processRemediateDeviceInstall(installJob());

    expect(result).toMatchObject({ deploymentsCreated: 0, errors: 1 });
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(resolveTargetMock).not.toHaveBeenCalled();
    expect(setSpy).toHaveBeenCalledWith({ installRemediationStatus: 'failed' });
    expect(recordDecisionMock).toHaveBeenCalledWith('device_org_changed');
    expect(recordPolicyAuditMock).toHaveBeenCalledWith(expect.objectContaining({
      ...owner,
      policyId: POLICY_ID,
      deviceId: DEVICE_ID,
      action: 'install_failed',
      details: expect.objectContaining({ reason: 'device_org_changed' }),
    }));
  });

  it('allows a moved device still owned by the partner-wide install policy', async () => {
    primeInstallDb(
      policyRow({ mode: 'allowlist', ...INSTALL_ARMED, orgId: null, partnerId: 'partner-1' }),
      MISSING_COMPLIANCE,
      { deviceOrgId: 'org-moved', organization: { partnerId: 'partner-1' } },
    );

    const result = await processRemediateDeviceInstall(installJob());

    expect(result).toMatchObject({ deploymentsCreated: 1, errors: 0 });
    expect(createPolicyDeploymentMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-moved' }));
  });

  it('refuses a policy that is armed for uninstall but NOT for install', async () => {
    primeInstallDb(
      policyRow({ mode: 'allowlist', enforceMode: true, remediationOptions: { autoUninstall: true } })
    );

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(policyAuditActions()).toContain('remediation_skipped_unarmed');
    // The refusal must land on the INSTALL column, never on the uninstall one —
    // a shared column would make a refused install look like a refused uninstall.
    const written = setSpy.mock.calls[0]![0];
    expect(written.installRemediationStatus).toBe('failed');
    expect(written.remediationStatus).toBeUndefined();
  });

  it('skips a job whose generation no longer matches the policy — the superseded-premise gate', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', approvalGeneration: 9, ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob({ generation: 7 }));

    expect(result.deploymentsCreated).toBe(0);
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('install_generation_mismatch');
  });

  // Every producer stamps the policy generation; a job without one cannot show
  // its premise still holds, so it installs nothing.
  it.each([
    ['missing', undefined],
    ['not a number', '9'],
  ])('refuses a job whose generation is %s', async (_label, generation) => {
    primeInstallDb(policyRow({ mode: 'allowlist', approvalGeneration: 9, ...INSTALL_ARMED }));
    const job: Record<string, unknown> = installJob({ generation });
    if (generation === undefined) delete job.generation;

    const result = await processRemediateDeviceInstall(job as never);

    expect(result.deploymentsCreated).toBe(0);
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('install_generation_mismatch');
  });

  it('records skipped, not failed, for a rule with no catalogId', async () => {
    resolveTargetMock.mockResolvedValue({ ok: false, reason: 'no_catalog_id' });
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(result.skipped).toBe(1);
    const written = setSpy.mock.calls.at(-1)![0];
    expect(written.installRemediationStatus).toBe('skipped');
    // "Never fail silently": the reason has to be greppable in the audit trail.
    const audit = recordPolicyAuditMock.mock.calls.at(-1)![0] as any;
    expect(JSON.stringify(audit.details)).toContain('no_catalog_id');
  });

  it('skips a platform mismatch instead of creating a guaranteed-failing deployment', async () => {
    resolveTargetMock.mockResolvedValue({ ok: false, reason: 'no_install_target_for_platform' });
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob());

    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('skipped');
  });

  it('does not queue a second deployment while one is unfinished', async () => {
    hasUnfinishedMock.mockResolvedValue(true);
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(recordDecisionMock).toHaveBeenCalledWith('command_deduped');
  });

  it('never installs onto an ephemeral Quick Support device', async () => {
    const results = [
      [policyRow({ mode: 'allowlist', ...INSTALL_ARMED })],
      [{ orgId: ORG_ID, osType: 'windows', isEphemeral: true }],
    ];
    let call = 0;
    selectMock.mockImplementation(() => chain(results[Math.min(call++, results.length - 1)]));

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
  });

  it('deduplicates two rules that name the same catalogId into one deployment', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }), {
      ...MISSING_COMPLIANCE,
      violations: [
        { type: 'missing', rule: { name: 'Chrome', catalogId: 'cat-1' }, severity: 'high' },
        { type: 'missing', rule: { name: 'Chrome (alias)', catalogId: 'cat-1' }, severity: 'high' },
      ],
    });

    const result = await processRemediateDeviceInstall(installJob({ catalogIds: ['cat-1', 'cat-1'] }));

    expect(result.deploymentsCreated).toBe(1);
    expect(createPolicyDeploymentMock).toHaveBeenCalledTimes(1);
  });

  it('ignores unauthorized violations entirely — the install verb never uninstalls', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }), {
      ...MISSING_COMPLIANCE,
      violations: [found('Unwanted App', '1.0')],
    });

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
  });

  it('installs ONLY the intersection of the payload and the still-missing catalogIds', async () => {
    // A replayed or forged job naming an in-tenant catalog item the policy
    // never asked for must install nothing for that item. The tenancy guard in
    // resolvePolicyInstallTarget cannot see this: cat-99 may be perfectly
    // reachable from the device's own org.
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(
      installJob({ catalogIds: ['cat-1', 'cat-99'] })
    );

    expect(result.deploymentsCreated).toBe(1);
    expect(resolveTargetMock).toHaveBeenCalledTimes(1);
    expect(resolveTargetMock).toHaveBeenCalledWith(expect.objectContaining({ catalogId: 'cat-1' }));
  });

  it('skips when the compliance row no longer reports any of the payload catalogIds missing', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }), {
      ...MISSING_COMPLIANCE,
      violations: [{ type: 'missing', rule: { name: 'Firefox', catalogId: 'cat-other' }, severity: 'high' }],
    });

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('skipped');
  });

  it('never touches installRemediationAttempts — that counter belongs to the compliance worker', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    await processRemediateDeviceInstall(installJob());

    for (const call of setSpy.mock.calls) {
      expect(call[0]).not.toHaveProperty('installRemediationAttempts');
    }
  });


  it('audits an all-skipped pass as install_skipped, never install_queued', async () => {
    // Review finding (silent-failure-hunter, CRITICAL): the audit `action` is
    // the queryable dimension a technician filters on to answer "did Breeze
    // actually try to install anything here?". Reporting install_queued for a
    // pass that created zero deployments is a durable lie in the forensic
    // trail — the contradiction is buried in details.deploymentsCreated.
    resolveTargetMock.mockResolvedValue({ ok: false, reason: 'catalog_item_not_reachable' });
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(result.errors).toBe(0);
    expect(policyAuditActions()).toContain('install_skipped');
    expect(policyAuditActions()).not.toContain('install_queued');
  });

  it('audits install_failed and writes failed when every deployment creation throws', async () => {
    createPolicyDeploymentMock.mockRejectedValue(new Error('boom'));
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(installJob());

    expect(result.deploymentsCreated).toBe(0);
    expect(result.errors).toBe(1);
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('failed');
    expect(policyAuditActions()).toContain('install_failed');
    expect(recordDecisionMock).toHaveBeenCalledWith('command_failed');
    const audit = recordPolicyAuditMock.mock.calls.at(-1)![0] as any;
    expect(JSON.stringify(audit.details)).toContain('boom');
  });

  it('a PARTIAL failure still reports pending and install_queued — one real install did happen', async () => {
    createPolicyDeploymentMock
      .mockResolvedValueOnce({ deploymentId: 'dep-ok', status: 'pending' })
      .mockRejectedValueOnce(new Error('second one failed'));
    resolveTargetMock
      .mockResolvedValueOnce({
        ok: true,
        target: { kind: 'install_method', catalogId: 'cat-1', installMethodId: 'im-1' },
      })
      .mockResolvedValueOnce({
        ok: true,
        target: { kind: 'install_method', catalogId: 'cat-2', installMethodId: 'im-2' },
      });
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }), {
      ...MISSING_COMPLIANCE,
      violations: [
        { type: 'missing', rule: { name: 'Chrome', catalogId: 'cat-1' }, severity: 'high' },
        { type: 'missing', rule: { name: 'Slack', catalogId: 'cat-2' }, severity: 'high' },
      ],
    });

    const result = await processRemediateDeviceInstall(installJob({ catalogIds: ['cat-1', 'cat-2'] }));

    expect(result.deploymentsCreated).toBe(1);
    expect(result.errors).toBe(1);
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('pending');
    expect(policyAuditActions()).toContain('install_queued');
  });

  it('names a dropped payload catalogId in the audit instead of discarding it silently', async () => {
    // Review finding (HIGH): the intersection used to `continue` with no record
    // at all, so a stale or forged id left the trail only as an implicit gap
    // between requestedCatalogIds and resolvedCatalogIds — with no reason.
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    const result = await processRemediateDeviceInstall(
      installJob({ catalogIds: ['cat-1', 'cat-99'] })
    );

    expect(result.skipped).toBe(1);
    const audit = recordPolicyAuditMock.mock.calls.at(-1)![0] as any;
    const details = JSON.stringify(audit.details);
    expect(details).toContain('not_currently_missing');
    expect(details).toContain('cat-99');
  });

  it('settles a converged device to completed, not skipped — a discriminating assertion', async () => {
    // Without asserting the status/decision this case is satisfied identically
    // by the fall-through 'skipped' outcome, so deleting the convergence branch
    // would not fail it.
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }), {
      ...MISSING_COMPLIANCE,
      violations: [found('Unwanted App', '1.0')],
    });

    await processRemediateDeviceInstall(installJob());

    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('completed');
    expect(recordDecisionMock).toHaveBeenCalledWith('no_violations');
  });

  it('rethrows an unexpected error after resetting the row to failed, so BullMQ retries', async () => {
    resolveTargetMock.mockRejectedValue(new Error('pg exploded'));
    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));

    await expect(processRemediateDeviceInstall(installJob())).rejects.toThrow('pg exploded');
    // Swallowing it would complete the job, drop the device, and never retry.
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('failed');
  });

  it('records a metric for every invisible early return', async () => {
    // Review finding (HIGH): these three returns produced no metric and no
    // audit row, and because they do not throw they never reach the worker's
    // Sentry safety net either — a job dropped here was invisible everywhere.
    primeInstallDb(null);
    await processRemediateDeviceInstall(installJob());
    expect(recordDecisionMock).toHaveBeenCalledWith('install_policy_not_found');

    vi.clearAllMocks();
    const ephemeral = [
      [policyRow({ mode: 'allowlist', ...INSTALL_ARMED })],
      [{ orgId: ORG_ID, osType: 'windows', isEphemeral: true }],
    ];
    let call = 0;
    selectMock.mockImplementation(() => chain(ephemeral[Math.min(call++, ephemeral.length - 1)]));
    await processRemediateDeviceInstall(installJob());
    expect(recordDecisionMock).toHaveBeenCalledWith('install_ephemeral_device');

    vi.clearAllMocks();
    const noCompliance = [
      [policyRow({ mode: 'allowlist', ...INSTALL_ARMED })],
      [{ orgId: ORG_ID, osType: 'windows', isEphemeral: false }],
      [],
    ];
    call = 0;
    selectMock.mockImplementation(() =>
      chain(noCompliance[Math.min(call++, noCompliance.length - 1)])
    );
    await processRemediateDeviceInstall(installJob());
    expect(recordDecisionMock).toHaveBeenCalledWith('install_compliance_row_missing');
  });

  it('leaves a per-device audit trail for a superseded job, not just a fleet-wide counter', async () => {
    primeInstallDb(policyRow({ mode: 'allowlist', approvalGeneration: 9, ...INSTALL_ARMED }));

    await processRemediateDeviceInstall(installJob({ generation: 7 }));

    const audit = recordPolicyAuditMock.mock.calls.at(-1)?.[0] as any;
    expect(audit).toBeDefined();
    expect(audit.deviceId).toBe(DEVICE_ID);
    expect(JSON.stringify(audit.details)).toContain('generation');
  });

  it('routes install-remediate-device to the install processor and leaves uninstall alone', async () => {
    // Replaces W02's parking branch. The bullmq mock at the top of this file
    // replaces Worker with a class that ignores its processor, so capture the
    // processor argument directly.
    const captured: Array<(job: any) => Promise<unknown>> = [];
    const bullmq = await import('bullmq');
    const OriginalWorker = (bullmq as any).Worker;
    (bullmq as any).Worker = class {
      constructor(_name: string, processor: (job: any) => Promise<unknown>) {
        captured.push(processor);
      }
      on = vi.fn();
      close = vi.fn();
    };

    createSoftwareRemediationWorker();
    (bullmq as any).Worker = OriginalWorker;

    const processor = captured[0]!;

    primeInstallDb(policyRow({ mode: 'allowlist', ...INSTALL_ARMED }));
    const installResult: any = await processor({ data: installJob() });
    expect(installResult).toHaveProperty('deploymentsCreated');
    expect(installResult).not.toHaveProperty('commandsQueued');

    primeDb(policyRow({ enforceMode: false }));
    const uninstallResult: any = await processor({
      data: { type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID },
    });
    expect(uninstallResult).toHaveProperty('commandsQueued');
    expect(uninstallResult).not.toHaveProperty('deploymentsCreated');
  });
});

describe('processRemediateDevice: per-rule arming with autoRemove (#8959 W4a)', () => {
  const KEEP_REMOVING = {
    enforceMode: true,
    remediationOptions: null,
    rules: { software: [{ name: 'Unwanted App', autoRemove: true }, { name: 'Other App' }] },
  };
  const TWO_VIOLATIONS = {
    ...COMPLIANCE_ROW,
    violations: [
      found('Unwanted App', '1.0'),
      found('Other App', '2.0'),
    ],
  };
  const queuedNames = () => queueCommandMock.mock.calls.map((c: any[]) => c[2].name);

  it('an auto job uninstalls only violations whose live matching rule is armed', async () => {
    primeDb(policyRow(KEEP_REMOVING), { compliance: TWO_VIOLATIONS });
    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
    expect(result.commandsQueued).toBe(1);
    expect(queuedNames()).toEqual(['Unwanted App']);
  });

  it('re-matches live rules after the flag is removed', async () => {
    primeDb(policyRow({
      ...KEEP_REMOVING,
      rules: { software: [{ name: 'Unwanted App' }, { name: 'Other App' }, { name: 'Third App', autoRemove: true }] },
    }), { compliance: TWO_VIOLATIONS });
    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    // Nothing armed on this device: not a failure and not an attempt.
    const last = setSpy.mock.calls.at(-1)![0];
    expect(last.remediationStatus).toBe('none');
    expect(last).not.toHaveProperty('uninstallRemediationAttempts');
  });

  it('two rules with one name, one flagged: armed', async () => {
    primeDb(policyRow({
      ...KEEP_REMOVING,
      rules: { software: [{ name: 'Unwanted App', reason: 'old' }, { name: 'Unwanted App', autoRemove: true }] },
    }));
    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
    expect(result.commandsQueued).toBe(1);
  });

  it('a verified manual job keeps today\'s meaning except protected titles', async () => {
    primeDb(policyRow({ enforceMode: false, rules: { software: [{ name: 'Unwanted App' }, { name: 'Breeze*' }] } }), {
      compliance: {
        ...TWO_VIOLATIONS,
        violations: [...TWO_VIOLATIONS.violations, found('Breeze Agent', '2.0.0')],
      },
      consumeResult: [{ requestedByUserId: 'admin-9' }],
    });
    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID,
      trigger: 'manual', requestedByUserId: 'admin-9', manualRequestId: 'req-1',
    });
    expect(result.commandsQueued).toBe(2);
    expect(queuedNames()).toEqual(['Unwanted App', 'Other App']);
  });

  it('an armed policy whose only violation is a protected title queues nothing, records why, and counts no attempt', async () => {
    primeDb(policyRow({ ...ARMED, rules: { software: [{ name: 'Breeze*' }] } }), {
      compliance: { ...COMPLIANCE_ROW, violations: [found('Breeze Agent', '2.0.0')] },
    });
    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
    expect(result.commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    const last = setSpy.mock.calls.at(-1)![0];
    expect(last.remediationStatus).toBe('none');
    expect(last).not.toHaveProperty('uninstallRemediationAttempts');
    expect(JSON.stringify(last.remediationErrors)).toContain('cannot be removed');
  });
});

describe('processRemediateDevice: a finding names its rule, and only that rule removes', () => {
  const auto = () => processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
  const payloads = () => queueCommandMock.mock.calls.map((c: any[]) => c[2]);

  it('a finding from before this version queues nothing, is not an attempt, and leaves the row free for the next pass', async () => {
    const old = { type: 'unauthorized', software: { name: 'Unwanted App', version: '1.0', vendor: null }, rule: { name: 'Unwanted App' } };
    primeDb(policyRow(ARMED), { compliance: { ...COMPLIANCE_ROW, violations: [old] } });
    expect(await auto()).toMatchObject({ commandsQueued: 0, errors: 0 });
    expect(queueCommandMock).not.toHaveBeenCalled();
    const last = setSpy.mock.calls.at(-1)![0];
    expect(last).toMatchObject({ remediationStatus: 'none', remediationErrors: null });
    expect(last).not.toHaveProperty('uninstallRemediationAttempts');
    expect(last).not.toHaveProperty('lastRemediationAttempt');
  });

  it('the command carries the vendor, the catalog item and the rule', async () => {
    const rule = { name: 'Unwanted App', vendor: 'Acme', autoRemove: true };
    primeDb(policyRow({ ...ARMED, remediationOptions: null, rules: { software: [rule] } }), {
      compliance: { ...COMPLIANCE_ROW, violations: [found('Unwanted App', '1.0', { vendor: 'Acme', catalogId: 'cat-1', rule: { vendor: 'Acme' } })] },
    });
    await auto();
    expect(payloads()).toEqual([{
      name: 'Unwanted App', version: '1.0', vendor: 'Acme', catalogId: 'cat-1',
      rule: { list: 'software', name: 'Unwanted App', vendor: 'Acme' },
      policyId: POLICY_ID, complianceStatusId: 'cs-1', source: 'software_policy',
    }]);
  });

  it('for an unnamed title of a strict allowlist the command says that no rule made the finding', async () => {
    primeDb(policyRow({ ...ARMED, mode: 'allowlist', rules: { software: [{ name: 'Allowed' }] } }), {
      compliance: { ...COMPLIANCE_ROW, violations: [found('Unnamed', '1.0', { rule: null })] },
    });
    await auto();
    expect(payloads()).toEqual([expect.objectContaining({ name: 'Unnamed', rule: null })]);
  });

  it('one name and version of two vendors: the vendor whose rule is armed is removed, whichever comes first', async () => {
    const lists = { software: [{ name: 'Unwanted App', vendor: 'First' }, { name: 'Unwanted App', vendor: 'Second', autoRemove: true }] };
    primeDb(policyRow({ enforceMode: true, rules: lists }), {
      compliance: {
        ...COMPLIANCE_ROW,
        violations: ['First', 'Second'].map((vendor) => found('Unwanted App', '1.0', { vendor, rule: { vendor } })),
      },
    });
    expect((await auto()).commandsQueued).toBe(1);
    expect(payloads()[0]).toMatchObject({ vendor: 'Second' });
  });

  it('a manual job still removes a finding from before this version, and its command names no rule', async () => {
    const old = { type: 'unauthorized', software: { name: 'Unwanted App', version: '1.0' }, rule: { name: 'Unwanted App' } };
    primeDb(policyRow(), { compliance: { ...COMPLIANCE_ROW, violations: [old] }, consumeResult: [{ requestedByUserId: 'admin-9' }] });
    const result = await processRemediateDevice({
      type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'manual', requestedByUserId: 'admin-9', manualRequestId: 'req-1',
    });
    expect(result.commandsQueued).toBe(1);
    expect(payloads()[0]).not.toHaveProperty('rule');
  });
});

describe('processRemediateDevice: each title waits for itself (#15435)', () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const auto = () => processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'auto' });
  const policy = (otherSince: Date) => policyRow({
    enforceMode: true,
    remediationOptions: { autoUninstall: true, gracePeriod: 24 },
    rules: { software: [{ name: 'Unwanted App', since: ago(50).toISOString() }, { name: 'Other App', since: otherSince.toISOString() }] },
  });
  const old = (name: string) => ({ ...found(name, '1.0', { rule: { since: ago(50).toISOString() } }), detectedAt: ago(40).toISOString() });
  const row = (over: Record<string, unknown> = {}) => ({ ...COMPLIANCE_ROW, violations: [old('Other App'), old('Unwanted App')], inForceSince: null, outOfForceAt: null, ...over });
  const lastWrite = () => setSpy.mock.calls.at(-1)![0];

  it('the automatic job uninstalls the due titles only', async () => {
    // The finding still names the old start of Other App; the live rule was denied again an hour ago.
    primeDb(policy(ago(1)), { compliance: row() });
    expect((await auto()).commandsQueued).toBe(1);
    expect(queueCommandMock.mock.calls.map((call) => call[2].name)).toEqual(['Unwanted App']);
    expect(lastWrite()).toMatchObject({ remediationStatus: 'pending' });
  });

  it('the attempt count does not grow for a title that waits', async () => {
    primeDb(policy(ago(1)), { compliance: row({ violations: [old('Other App')] }) });
    expect((await auto()).commandsQueued).toBe(0);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(lastWrite()).toEqual({ remediationStatus: 'none', remediationErrors: null });
    expect(recordDecisionMock).toHaveBeenCalledWith('grace_period');
  });

  it('waits from the time the policy came into force on the device', async () => {
    primeDb(policy(ago(50)), { compliance: row({ inForceSince: ago(23) }) });
    expect((await auto()).commandsQueued).toBe(0);
    primeDb(policy(ago(50)), { compliance: row({ inForceSince: ago(25) }) });
    expect((await auto()).commandsQueued).toBe(2);
  });

  it('removes nothing while the policy is out of force on the device, also without a waiting time', async () => {
    primeDb(policyRow({ ...ARMED }), { compliance: row({ outOfForceAt: ago(1) }) });
    expect((await auto()).commandsQueued).toBe(0);
    expect(recordDecisionMock).toHaveBeenCalledWith('out_of_force');
  });

  it('a person\'s order does not wait', async () => {
    primeDb(policy(ago(1)), { compliance: row({ inForceSince: ago(1), outOfForceAt: ago(1) }), consumeResult: [{ requestedByUserId: 'user-1' }] });
    const result = await processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'manual', manualRequestId: 'req-1' });
    expect(result.commandsQueued).toBe(2);
  });
});

describe('processRemediateDevice: an order covers the titles that the person saw (#15436)', () => {
  type Installed = { name: string; version: string | null; vendor: string | null; catalogId: string | null };
  const installed = (name: string, version: string | null = '1.0', vendor: string | null = 'Acme'): Installed => ({ name, version, vendor, catalogId: null });
  const title = (name: string, version: string | null = '1.0', vendor: string | null = 'Acme') => ({ name, vendor, version });
  const orderedAt = new Date(Date.now() - 60_000);
  const before = new Date(orderedAt.getTime() - 3_600_000).toISOString();
  const after = new Date(orderedAt.getTime() + 1_000).toISOString();

  /** The person's order for the device, what is installed, what the last pass stored (default: the same) and the live rules. */
  function given(input: {
    order: unknown; inventory: Installed[]; stored?: Installed[]; rules?: Record<string, unknown>; mode?: string; decides?: string | null; inFlight?: unknown[];
  }) {
    primeDb(policyRow({ mode: input.mode ?? 'blocklist', rules: input.rules ?? { software: [{ name: 'Alpha' }, { name: 'Beta' }] } }), {
      compliance: { ...COMPLIANCE_ROW, violations: (input.stored ?? input.inventory).map((row) => found(row.name, row.version!, { vendor: row.vendor ?? undefined })) },
      consumeResult: [{ requestedByUserId: 'admin-9', titles: input.order, createdAt: orderedAt }],
      inFlight: input.inFlight,
    });
    inventoryMock.mockResolvedValue(new Map([[DEVICE_ID, input.inventory]]));
    decidingPolicyMock.mockResolvedValue(input.decides === undefined ? POLICY_ID : input.decides);
  }
  const run = () => processRemediateDevice({ type: 'remediate-device', policyId: POLICY_ID, deviceId: DEVICE_ID, trigger: 'manual', manualRequestId: 'req-1' });
  const removed = () => queueCommandMock.mock.calls.map((call: any[]) => call[2].name);
  const result = () => setSpy.mock.calls.at(-1)![0];

  it('removes only titles on the order that are still findings', async () => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha'), installed('Beta')] });
    expect((await run()).commandsQueued).toBe(1);
    expect(removed()).toEqual(['Alpha']);
    expect(result()).toMatchObject({ remediationStatus: 'pending', remediationErrors: null });
  });

  it('a title that the deciding list allows by now stays, and the result says so', async () => {
    given({ order: [title('Alpha'), title('Beta')], inventory: [installed('Alpha'), installed('Beta')], rules: { software: [{ name: 'Beta' }] } });
    await run();
    expect(removed()).toEqual(['Beta']);
    expect(result().remediationErrors).toEqual([{ softwareName: 'Alpha', message: expect.stringMatching(/^Not removed: .*does not remove/) }]);
  });

  it('a title that a strict allowlist permits by now stays', async () => {
    given({ mode: 'allowlist', order: [title('Alpha'), title('Beta')], inventory: [installed('Alpha'), installed('Beta')], rules: { software: [{ name: 'Alpha', permittedOnly: true }] } });
    await run();
    expect(removed()).toEqual(['Beta']);
  });

  it('a title denied after the order stays', async () => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha'), installed('Beta')], rules: { software: [{ name: 'Alpha', since: before }, { name: 'Beta', since: after }] } });
    await run();
    expect(removed()).toEqual(['Alpha']);
  });

  it.each([
    ['blocklist', { software: [{ name: 'Alpha', since: after }] }],
    ['allowlist', { allowUnknown: true, software: [], denied: [{ name: 'Alpha', since: after }] }],
    ['allowlist', { software: [{ name: 'Other' }], denied: [{ name: 'Alpha', since: after }] }],
  ])('a title on the order that was approved and then denied again stays: the denial of now is newer (%s)', async (mode, rules) => {
    given({ mode, order: [title('Alpha')], inventory: [installed('Alpha')], rules });
    expect((await run()).commandsQueued).toBe(0);
    expect(result()).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ softwareName: 'Alpha', message: expect.stringContaining('denied again') }] });
  });

  it('a newer denial beside the one the person saw does not hold the order back', async () => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha')], rules: { software: [{ name: 'Alpha', since: before }, { name: 'Al*', since: after }] } });
    await run();
    expect(removed()).toEqual(['Alpha']);
    expect(queueCommandMock.mock.calls[0]![2].rule).toEqual({ list: 'software', name: 'Alpha' });
  });

  it('a damaged start of a denial counts as newer', async () => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha')], rules: { software: [{ name: 'Alpha', since: 'soon' }] } });
    expect((await run()).commandsQueued).toBe(0);
  });

  it.each([
    ['never assigned', null],
    ['another policy', 'pol-2'],
  ])('the policy no longer decides the device (%s): the order ends and removes nothing', async (_case, decides) => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha')], decides });
    expect(await run()).toMatchObject({ commandsQueued: 0, errors: 0 });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(result()).toEqual({ remediationStatus: 'none', remediationErrors: [{ message: expect.stringContaining('no longer applies to the device') }] });
    expect(policyAuditActions()).toEqual(['remediation_order_ended']);
    expect(recordDecisionMock).toHaveBeenCalledWith('policy_not_deciding');
  });

  it('an order without a list (from before this wave) works as today', async () => {
    given({ order: null, inventory: [], stored: [installed('Alpha'), installed('Beta')], decides: 'pol-2' });
    expect((await run()).commandsQueued).toBe(2);
    expect(decidingPolicyMock).not.toHaveBeenCalled();
    expect(inventoryMock).not.toHaveBeenCalled();
  });

  it.each([['an empty list', []], ['a list that cannot be read', { all: true }]])('%s removes nothing; it is not "all"', async (_case, order) => {
    given({ order, inventory: [installed('Alpha')] });
    expect((await run()).commandsQueued).toBe(0);
    expect(result()).toMatchObject({ remediationStatus: 'none', remediationErrors: null });
  });

  it('names, vendors and versions are compared without case and outer white space', async () => {
    given({ order: [title(' ALPHA ', ' 1.0 ', 'acme')], inventory: [installed('Alpha')] });
    await run();
    expect(removed()).toEqual(['Alpha']);
  });

  it('a version of now that the person did not see stays, and the result says so', async () => {
    given({ order: [title('Alpha', '1.0')], inventory: [installed('Alpha', '2.0')] });
    expect((await run()).commandsQueued).toBe(0);
    expect(result()).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ softwareName: 'Alpha', message: expect.stringContaining('another version or publisher') }] });
    expect(result()).not.toHaveProperty('lastRemediationAttempt');
  });

  it('another vendor of the same name and version stays', async () => {
    given({ order: [title('Alpha', '1.0', 'Acme')], inventory: [installed('Alpha', '1.0', 'Other')] });
    expect((await run()).commandsQueued).toBe(0);
  });

  it('titles are judged on the inventory of now, also when the last pass stored no findings', async () => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha')], stored: [] });
    expect((await run()).commandsQueued).toBe(1);
    expect(removed()).toEqual(['Alpha']);
  });

  it('an approved title stays and is not reported as removed, also after the pass that took its finding away', async () => {
    given({ order: [title('Alpha')], inventory: [installed('Alpha')], stored: [], rules: { software: [{ name: 'Beta' }] } });
    expect((await run()).commandsQueued).toBe(0);
    expect(result()).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ softwareName: 'Alpha' }] });
    expect(recordPolicyAuditMock.mock.calls.at(-1)![0]).toMatchObject({
      action: 'remediation_order_ended', details: { reason: 'nothing_to_remove', titlesStaying: { notAFinding: 1, names: ['Alpha'] } },
    });
  });

  it('a title that is gone from the device is said to be gone', async () => {
    given({ order: [title('Alpha')], inventory: [], stored: [installed('Alpha')] });
    expect((await run()).commandsQueued).toBe(0);
    expect(result().remediationErrors).toEqual([{ softwareName: 'Alpha', message: expect.stringContaining('no longer on the device') }]);
  });

  it('a second order that finds nothing to do leaves the row waiting for the uninstall of the first', async () => {
    given({
      order: [title('Beta')], inventory: [installed('Alpha')],
      inFlight: [{ payload: { name: 'Alpha', version: '1.0', policyId: POLICY_ID, complianceStatusId: 'cs-1' } }],
    });
    expect((await run()).commandsQueued).toBe(0);
    expect(result().remediationStatus).toBe('pending');
  });

  it('names at most 20 titles that stay, and says how many more there are', async () => {
    given({ order: Array.from({ length: 25 }, (_, n) => title(`Gone ${n}`)), inventory: [installed('Alpha')] });
    await run();
    expect(result().remediationErrors).toHaveLength(21);
    expect(result().remediationErrors.at(-1)).toEqual({ message: '5 more titles of this order were not removed.' });
  });

  it('never removes a protected title, also when it is on the order', async () => {
    given({ order: [title('Breeze Agent')], inventory: [installed('Breeze Agent')], rules: { software: [{ name: 'Breeze*' }] } });
    expect((await run()).commandsQueued).toBe(0);
  });

  it.each([
    ['without automatic uninstall', {}],
    ['armed', ARMED],
  ])('a job whose order was used already returns at once (policy %s)', async (_case, over) => {
    // The first read after the UPDATE that found no row finds the used order.
    primeDb(policyRow(over), { consumeResult: [], inFlight: [{ id: 'req-1' }] });
    expect(await run()).toEqual({ policyId: POLICY_ID, deviceId: DEVICE_ID, commandsQueued: 0, errors: 0 });
    expect(queueCommandMock).not.toHaveBeenCalled();
    // The one update is the try to use the order.
    expect(setSpy.mock.calls.map(([values]: any[]) => Object.keys(values))).toEqual([['consumedAt']]);
    expect(policyAuditActions()).toEqual([]);
    expect(recordDecisionMock.mock.calls).toEqual([['order_already_used']]);
  });

  it('a job whose order is not there goes on as an automatic one', async () => {
    primeDb(policyRow(), { consumeResult: [], inFlight: [] });
    await run();
    expect(policyAuditActions()).toEqual(['remediation_skipped_unarmed']);
    expect(recordDecisionMock.mock.calls).toEqual([['policy_not_armed']]);
  });

  it('stores the titles of each device with its order; a device that is not in the list gets an empty one', async () => {
    const values = vi.fn((..._args: any[]) => chain([{ id: 'req-1', deviceId: DEVICE_ID }]));
    selectMock.mockReturnValueOnce(chain([{ orgId: ORG_ID, partnerId: null }])).mockReturnValueOnce(chain([{ id: DEVICE_ID, orgId: ORG_ID }, { id: 'dev-2', orgId: ORG_ID }]));
    insertMock.mockImplementation(() => ({ values }));
    await scheduleSoftwareRemediation(POLICY_ID, [DEVICE_ID, 'dev-2'], { trigger: 'manual', requestedByUserId: 'admin-9', titles: new Map([[DEVICE_ID, [title('Alpha')]]]) });
    expect(values.mock.calls[0]![0].map((row: any) => [row.deviceId, row.titles])).toEqual([[DEVICE_ID, [title('Alpha')]], ['dev-2', []]]);
    // The start of a denial comes from the same clock.
    expect(values.mock.calls[0]![0][0].createdAt).toBeInstanceOf(Date);
  });
});
