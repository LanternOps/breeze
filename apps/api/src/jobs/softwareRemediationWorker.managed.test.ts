/**
 * #6960 W02 — install remediation of a software policy GENERATED from a
 * security_agents link re-checks, immediately before dispatch:
 *  - that the device still resolves to the policy's link (an assignment was
 *    removed, or a closer opt-out link now wins → cancel), and
 *  - installer readiness for the device (org mapped, keys present, platform)
 *    → a not-ready vendor creates NO deployment.
 * Removing one vendor while another stays enabled is covered by the
 * generator's approval_generation bump (the existing generation gate).
 *
 * #15438 — an uninstall of another policy leaves a title alone on the devices
 * where such a generated policy installs it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { recordPolicyAuditMock, resolveLinkMock, applicabilityMock, linksMock, inventoryMock } = vi.hoisted(() => ({
  linksMock: vi.fn(async (_ids: readonly string[]) => new Map<string, string | null>()),
  inventoryMock: vi.fn(),
  recordPolicyAuditMock: vi.fn(async (..._args: any[]) => {}),
  resolveLinkMock: vi.fn(),
  applicabilityMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class { add = vi.fn(); getJob = vi.fn(); close = vi.fn(); },
  Worker: class { on = vi.fn(); close = vi.fn(); },
  Job: class {},
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../routes/metrics', () => ({ recordSoftwareRemediationDecision: vi.fn() }));
vi.mock('../services/commandQueue', () => ({ queueCommand: vi.fn(), CommandTypes: { SOFTWARE_UNINSTALL: 'software_uninstall' } }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/bullmqUtils', () => ({ isReusableState: vi.fn(() => false) }));
vi.mock('../services/softwarePolicyService', async (orig) => {
  const actual = await orig<typeof import('../services/softwarePolicyService')>();
  return { ...actual, getSoftwareInventoryByDeviceIds: inventoryMock, recordSoftwarePolicyAudit: recordPolicyAuditMock };
});
const { resolveTargetMock, createPolicyDeploymentMock } = vi.hoisted(() => ({
  resolveTargetMock: vi.fn(),
  createPolicyDeploymentMock: vi.fn(async () => ({ deploymentId: 'dep-1', status: 'pending' as const })),
}));
vi.mock('../services/softwarePolicyInstallRemediation', () => ({
  resolvePolicyInstallTarget: resolveTargetMock,
  hasUnfinishedPolicyOwnedInstall: vi.fn(async () => false),
  hasPolicyOwnedInstallSince: vi.fn(async () => false),
  createPolicyOwnedInstallDeployment: createPolicyDeploymentMock,
}));
vi.mock('../services/featureConfigResolver', () => ({
  resolveSecurityAgentsLinkForDevice: resolveLinkMock,
  resolveSecurityAgentsLinksForDevices: linksMock,
  resolveSoftwarePolicyForDevice: vi.fn(async () => 'pol-denial'),
}));
vi.mock('../services/securityAgents/managedRuleApplicability', () => ({
  loadManagedRulePlatforms: async () => ({ readiness: () => ({ ok: true }) }),
  loadManagedRuleApplicability: applicabilityMock,
}));

const { selectMock, updateMock } = vi.hoisted(() => ({ selectMock: vi.fn(), updateMock: vi.fn() }));
vi.mock('../db', () => ({
  db: { select: selectMock, update: updateMock, insert: vi.fn() },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: () => undefined,
}));

import { queueCommand } from '../services/commandQueue';
import { processRemediateDevice, processRemediateDeviceInstall } from './softwareRemediationWorker';

const POLICY_ID = 'pol-managed';
const DEVICE_ID = 'dev-1';
const ORG_ID = 'org-1';
const LINK_ID = 'link-1';
const CATALOG = 'cat-huntress';

function chain(result: unknown): any {
  const p: any = Promise.resolve(result);
  for (const m of ['from', 'innerJoin', 'where', 'limit', 'orderBy', 'returning', 'values', 'for']) p[m] = () => p;
  return p;
}

let setSpy: ReturnType<typeof vi.fn>;

const MANAGED_POLICY = {
  id: POLICY_ID,
  orgId: null,
  partnerId: 'partner-1',
  name: 'Security agents: Baseline',
  isActive: true,
  mode: 'allowlist',
  enforceMode: true,
  remediationOptions: { autoInstall: true, autoUninstall: false },
  approvalGeneration: 5,
  rules: { allowUnknown: true, software: [{ name: 'Huntress Agent*', catalogId: CATALOG }] },
  managedByLinkId: LINK_ID,
};

const COMPLIANCE = {
  id: 'cs-1',
  policyId: POLICY_ID,
  deviceId: DEVICE_ID,
  violations: [{ type: 'missing', rule: { name: 'Huntress Agent*', catalogId: CATALOG }, severity: 'high' }],
  installRemediationStatus: 'pending',
  lastChecked: new Date('2026-01-01T00:00:00.000Z'),
};

/** policy → device → compliance → organizations (partner-owned ownership check). */
function primeDb(policy: Record<string, unknown> = MANAGED_POLICY) {
  const results = [
    [policy],
    [{ orgId: ORG_ID, osType: 'windows', isEphemeral: false, parked: false }],
    [COMPLIANCE],
    [{ partnerId: 'partner-1' }],
  ];
  let call = 0;
  selectMock.mockImplementation(() => chain(results[Math.min(call++, results.length - 1)]));
  setSpy = vi.fn(() => chain([]));
  updateMock.mockImplementation(() => ({ set: setSpy }));
}

function job() {
  return { type: 'install-remediate-device' as const, policyId: POLICY_ID, deviceId: DEVICE_ID, catalogIds: [CATALOG], generation: 5, attempt: 1 };
}

function ready() {
  return { filterViolations: (_d: string, v: unknown[]) => ({ violations: v, notApplicable: [] }) };
}

function notReady(reason: string) {
  return {
    filterViolations: (_d: string, v: Array<{ rule?: { catalogId?: string } }>) => ({
      violations: [],
      notApplicable: v.map((x) => ({ catalogId: x.rule?.catalogId, vendor: 'huntress', reason })),
    }),
  };
}

function lastAudit(): Record<string, any> {
  return recordPolicyAuditMock.mock.calls.at(-1)![0];
}

describe('processRemediateDeviceInstall — managed (security agents) policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveTargetMock.mockResolvedValue({ ok: true, target: { kind: 'version', catalogId: CATALOG, softwareVersionId: 'v-1' } });
    resolveLinkMock.mockResolvedValue({ linkId: LINK_ID, configPolicyId: 'cp-1', assignedPolicyId: 'cp-1', inlineSettings: { version: 1, agents: [] } });
    applicabilityMock.mockResolvedValue(ready());
  });

  it('dispatches when the device still resolves to the link and the vendor is ready', async () => {
    primeDb();
    const result = await processRemediateDeviceInstall(job());
    expect(resolveLinkMock).toHaveBeenCalledWith(DEVICE_ID);
    expect(result.deploymentsCreated).toBe(1);
  });

  it('(a) the device no longer resolves to any security_agents link (assignment removed): no deployment', async () => {
    primeDb();
    resolveLinkMock.mockResolvedValueOnce(null);
    const result = await processRemediateDeviceInstall(job());
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(result.deploymentsCreated).toBe(0);
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('skipped');
    expect(lastAudit()).toMatchObject({ action: 'install_skipped', details: { reason: 'no_longer_targeted' } });
  });

  it('(b) a closer security_agents link (e.g. an opt-out) now wins: no deployment', async () => {
    primeDb();
    resolveLinkMock.mockResolvedValueOnce({ linkId: 'closer-link', configPolicyId: 'cp-2', assignedPolicyId: 'cp-2', inlineSettings: { version: 1, agents: [] } });
    const result = await processRemediateDeviceInstall(job());
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(result.deploymentsCreated).toBe(0);
  });

  it('(c) a superseded job (vendor removed → generation bumped) is refused before re-resolving', async () => {
    primeDb({ ...MANAGED_POLICY, approvalGeneration: 6 });
    const result = await processRemediateDeviceInstall(job());
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(result.deploymentsCreated).toBe(0);
  });

  it('second-line readiness: a vendor that is not ready for the device creates no deployment and says why', async () => {
    primeDb();
    applicabilityMock.mockResolvedValueOnce(notReady('org_key_missing'));
    const result = await processRemediateDeviceInstall(job());
    expect(createPolicyDeploymentMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deploymentsCreated: 0, skipped: 1, errors: 0 });
    expect(lastAudit().details.skipped).toEqual([
      expect.objectContaining({ catalogId: CATALOG, reason: 'installer_not_ready', readiness: 'org_key_missing' }),
    ]);
    expect(setSpy.mock.calls.at(-1)![0].installRemediationStatus).toBe('skipped');
  });

  it('readiness is evaluated for the DEVICE (its org and os)', async () => {
    primeDb();
    await processRemediateDeviceInstall(job());
    expect(applicabilityMock.mock.calls[0]![1]).toEqual([{ deviceId: DEVICE_ID, orgId: ORG_ID, osType: 'windows' }]);
  });

  it('an ordinary policy is never re-resolved through the security_agents dimension', async () => {
    primeDb({ ...MANAGED_POLICY, orgId: ORG_ID, partnerId: null, managedByLinkId: null });
    const result = await processRemediateDeviceInstall(job());
    expect(resolveLinkMock).not.toHaveBeenCalled();
    expect(applicabilityMock).not.toHaveBeenCalled();
    expect(result.deploymentsCreated).toBe(1);
  });
});

describe('processRemediateDevice — a wildcard denial over a managed title (#15438)', () => {
  const AGENT = { name: 'Huntress Agent 7', version: '7.0', vendor: 'Huntress', catalogId: null };
  const TOOLBAR = { name: 'Huntress Toolbar', version: '1.0', vendor: null, catalogId: null };
  const RULE = { name: 'Huntress*', autoRemove: true };
  const DENIAL = {
    id: 'pol-denial', orgId: ORG_ID, partnerId: null, name: 'Denials', isActive: true, mode: 'blocklist', enforceMode: true,
    remediationOptions: null, rules: { software: [RULE] },
  };
  const removed = () => vi.mocked(queueCommand).mock.calls.map((call) => (call[2] as { name: string }).name);
  const lastStatus = () => setSpy.mock.calls.at(-1)![0];
  const NOTE = { softwareName: AGENT.name, message: expect.stringMatching(/Breeze manages it/) };

  /** policy → device → compliance → the managed policies → the device's system → the uninstalls in flight; an update returns the order that it uses up. */
  function prime(titles: Array<typeof AGENT | typeof TOOLBAR>, order: unknown[] = [], policy: Record<string, unknown> = {}) {
    const violations = titles.map((software) => ({ type: 'unauthorized', software, rule: { ...RULE, list: 'software' }, detectedAt: new Date(Date.now() - 3_600_000).toISOString() }));
    const results = [
      [{ ...DENIAL, ...policy }], [{ orgId: ORG_ID, isEphemeral: false }],
      [{ id: 'cs-2', policyId: DENIAL.id, deviceId: DEVICE_ID, violations, lastRemediationAttempt: null, remediationStatus: 'pending' }],
      [{ managedByLinkId: LINK_ID, rules: MANAGED_POLICY.rules }], [{ id: DEVICE_ID, osType: 'windows' }], [],
    ];
    let call = 0;
    selectMock.mockImplementation(() => chain(results[Math.min(call++, results.length - 1)]));
    setSpy = vi.fn(() => chain(order));
    updateMock.mockImplementation(() => ({ set: setSpy }));
    inventoryMock.mockResolvedValue(new Map([[DEVICE_ID, titles]]));
  }
  const automatic = () => processRemediateDevice({ type: 'remediate-device', policyId: DENIAL.id, deviceId: DEVICE_ID, trigger: 'auto' });
  const ordered = () => processRemediateDevice({ type: 'remediate-device', policyId: DENIAL.id, deviceId: DEVICE_ID, trigger: 'manual', manualRequestId: 'req-1' });

  beforeEach(() => {
    vi.clearAllMocks();
    linksMock.mockResolvedValue(new Map([[DEVICE_ID, LINK_ID]]));
  });

  it('the automatic uninstall leaves the managed title alone, and says so', async () => {
    prime([AGENT, TOOLBAR]);
    expect(await automatic()).toMatchObject({ commandsQueued: 1 });
    expect(removed()).toEqual([TOOLBAR.name]);
    expect(lastStatus()).toMatchObject({ remediationStatus: 'pending', remediationErrors: [NOTE] });
  });

  it('with only managed titles it queues nothing and counts no attempt', async () => {
    prime([AGENT]);
    expect(await automatic()).toMatchObject({ commandsQueued: 0, errors: 0 });
    expect(removed()).toEqual([]);
    expect(lastStatus()).toEqual({ remediationStatus: 'none', remediationErrors: [NOTE], uninstallRemediationAttempts: 0 });
  });

  it('says so also while the other titles still wait', async () => {
    prime([AGENT, TOOLBAR], [], { remediationOptions: { gracePeriod: 48 } });
    await automatic();
    expect(removed()).toEqual([]);
    expect(lastStatus()).toEqual({ remediationStatus: 'none', remediationErrors: [NOTE] });
  });

  it('only on the devices where the managed policy installs it', async () => {
    linksMock.mockResolvedValue(new Map([[DEVICE_ID, 'another-link']]));
    prime([AGENT, TOOLBAR]);
    await automatic();
    expect(removed()).toEqual([AGENT.name, TOOLBAR.name]);
  });

  it('Remediate leaves it alone, and the audit entry counts it', async () => {
    prime([AGENT, TOOLBAR], [{ requestedByUserId: 'user-1', titles: [AGENT, TOOLBAR], createdAt: new Date() }]);
    await ordered();
    expect(removed()).toEqual([TOOLBAR.name]);
    expect(lastStatus().remediationErrors).toEqual([NOTE]);
    expect(lastAudit().details.titlesStaying).toMatchObject({ managed: 1, notAFinding: 0, names: [AGENT.name] });
  });

  it('an order from before orders named their titles leaves it alone too', async () => {
    prime([AGENT, TOOLBAR], [{ requestedByUserId: 'user-1', titles: null, createdAt: new Date() }]);
    await ordered();
    expect(removed()).toEqual([TOOLBAR.name]);
    expect(lastStatus().remediationErrors).toEqual([NOTE]);
  });

  it('the finding stays: no write touches the violations', async () => {
    prime([AGENT]);
    await automatic();
    for (const [values] of setSpy.mock.calls) expect(values).not.toHaveProperty('violations');
  });
});
