import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
// Mock the service modules so the test does not drag the websocket / resolver
// import chains into a DB-less unit run. processRebootCandidate is tested with
// injected deps; decideRebootCommand is pure (defined in the worker module).
vi.mock('../services/commandQueue', () => ({ queueCommandForExecution: vi.fn() }));
vi.mock('../services/featureConfigResolver', () => ({
  resolveMaintenanceConfigForDevice: vi.fn(),
  isInMaintenanceWindow: vi.fn(),
  resolvePatchConfigForDevice: vi.fn(),
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../services/patchAlerts', () => ({
  REBOOT_PENDING_ALERT_THRESHOLD_DAYS: 7,
  emitRebootPendingAlert: vi.fn().mockResolvedValue(null),
  loadOldestRebootRequiredSince: vi.fn().mockResolvedValue(null),
  resolveClearedRebootPendingAlerts: vi.fn().mockResolvedValue(0),
}));

import {
  decideRebootCommand,
  rebootWarranted,
  processRebootCandidate,
  runMaintenanceRebootSweep,
  REBOOT_DEDUP_STATUSES,
} from './maintenanceRebootWorker';
import { DEFAULT_REBOOT_DELAY_MINUTES, DEFERRAL_OFF } from '../services/patchRebootHandler';
import { emitRebootPendingAlert, loadOldestRebootRequiredSince } from '../services/patchAlerts';
import { isInMaintenanceWindow } from '../services/featureConfigResolver';
import { captureException, captureMessage } from '../services/sentry';

beforeEach(() => {
  vi.mocked(captureException).mockClear();
  vi.mocked(captureMessage).mockClear();
});

// #3197: the grace period is no longer a constant in this module. It resolves
// from the device's effective patch policy — the same setting the post-patch
// reboot path reads — so the two reboot paths cannot drift apart again. The old
// MAINTENANCE_REBOOT_GRACE_MINUTES export is gone.
const POLICY_DELAY = 42;

describe('REBOOT_DEDUP_STATUSES', () => {
  it('covers exactly pending, sent, and completed (not failed/timeout/cancelled)', () => {
    expect(REBOOT_DEDUP_STATUSES).toEqual(['pending', 'sent', 'completed']);
  });
});

describe('decideRebootCommand', () => {
  it('returns null when rebootIfPending is false', () => {
    expect(decideRebootCommand({ rebootIfPending: false, windowActive: true, osType: 'windows', delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} })).toBeNull();
  });

  it('returns null when the window is not active', () => {
    expect(decideRebootCommand({ rebootIfPending: true, windowActive: false, osType: 'windows', delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} })).toBeNull();
  });

  it('returns null on macOS even when active and enabled', () => {
    expect(decideRebootCommand({ rebootIfPending: true, windowActive: true, osType: 'macos', delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} })).toBeNull();
  });

  it('carries the policy-resolved grace onto the Windows schedule_reboot payload', () => {
    expect(decideRebootCommand({ rebootIfPending: true, windowActive: true, osType: 'windows', delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} })).toEqual({
      type: 'schedule_reboot',
      payload: {
        delayMinutes: POLICY_DELAY,
        reason: 'Pending reboot — maintenance window',
        source: 'maintenance_window',
        deadline: expect.any(String),
        allowDeferral: false,
        maxDeferrals: 0,
        deferralMinutes: 0,
      },
    });
  });

  // #9181: Linux rides the same warn-then-reboot manager as Windows. The old
  // `reboot` + bare `delay` path (an OS-scheduled `shutdown -r +N`) could not
  // carry the deferral budget or the #8030 prompt text, so a Linux user was
  // never offered Postpone and never saw the operator's custom copy.
  it('sends Linux the same schedule_reboot payload Windows gets (#9181)', () => {
    const params = { rebootIfPending: true, windowActive: true, delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} };
    const linux = decideRebootCommand({ ...params, osType: 'linux' });
    expect(linux).toEqual({
      type: 'schedule_reboot',
      payload: {
        delayMinutes: POLICY_DELAY,
        reason: 'Pending reboot — maintenance window',
        source: 'maintenance_window',
        deadline: expect.any(String),
        allowDeferral: false,
        maxDeferrals: 0,
        deferralMinutes: 0,
      },
    });
    const windows = decideRebootCommand({ ...params, osType: 'windows' });
    expect(Object.keys(linux!.payload).sort()).toEqual(Object.keys(windows!.payload).sort());
  });

  it('never sends Linux the legacy reboot command or its bare delay key (#9181)', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'linux',
      delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {},
    });
    expect(decision?.type).not.toBe('reboot');
    expect(decision!.payload).not.toHaveProperty('delay');
  });

  it('carries the deferral budget onto the Linux payload when enabled (#9181)', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'linux',
      delayMinutes: POLICY_DELAY,
      deferral: { allowDeferral: true, maxDeferrals: 3, deferralMinutes: 60 },
      promptText: {},
    });
    expect(decision?.type).toBe('schedule_reboot');
    expect(decision!.payload).toMatchObject({
      allowDeferral: true, maxDeferrals: 3, deferralMinutes: 60,
    });
  });

  it('carries the deferral budget onto the Windows payload when enabled', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'windows',
      delayMinutes: 15,
      deferral: { allowDeferral: true, maxDeferrals: 2, deferralMinutes: 60 },
      promptText: {},
    });
    expect(decision?.type).toBe('schedule_reboot');
    expect(decision!.payload).toMatchObject({
      allowDeferral: true, maxDeferrals: 2, deferralMinutes: 60,
    });
  });

  it('adds no prompt keys to the Windows payload when the policy sets no text (#8030)', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'windows',
      delayMinutes: 15, deferral: DEFERRAL_OFF, promptText: {},
    });
    expect(Object.keys(decision!.payload).sort()).toEqual(
      ['allowDeferral', 'deadline', 'deferralMinutes', 'delayMinutes', 'maxDeferrals', 'reason', 'source'],
    );
  });

  it('carries the #8030 prompt text onto the Linux payload (#9181)', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'linux',
      delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF,
      promptText: { title: 'Neustart', body: 'Bitte speichern', button: 'Jetzt' },
    });
    expect(decision?.type).toBe('schedule_reboot');
    expect(decision!.payload).toMatchObject({
      promptTitle: 'Neustart', promptBody: 'Bitte speichern', promptButton: 'Jetzt',
    });
  });

  it('clamps the Linux maintenance-window deadline to the end of the window (#9181)', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'linux',
      delayMinutes: 15,
      deferral: { allowDeferral: true, maxDeferrals: 4, deferralMinutes: 60 },
      promptText: {},
      windowEndsAt: new Date(Date.now() + 45 * 60_000),
    });
    const deadline = (decision!.payload as { deadline: string }).deadline;
    const minutesOut = (Date.parse(deadline) - Date.now()) / 60000;
    expect(minutesOut).toBeGreaterThan(44);
    expect(minutesOut).toBeLessThanOrEqual(45);
  });

  it('clamps the maintenance-window deadline to the end of the window', () => {
    // Budget would allow 15 + 240 = 255 minutes; the window closes in 45.
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'windows',
      delayMinutes: 15,
      deferral: { allowDeferral: true, maxDeferrals: 4, deferralMinutes: 60 },
      promptText: {},
      windowEndsAt: new Date(Date.now() + 45 * 60_000),
    });
    expect(decision?.type).toBe('schedule_reboot');
    const deadline = (decision!.payload as { deadline: string }).deadline;
    const minutesOut = (Date.parse(deadline) - Date.now()) / 60000;
    expect(minutesOut).toBeGreaterThan(44);
    expect(minutesOut).toBeLessThanOrEqual(45);
  });

  it('with deferral off, the deadline is the scheduled reboot time itself', () => {
    const decision = decideRebootCommand({
      rebootIfPending: true, windowActive: true, osType: 'windows',
      delayMinutes: 15, deferral: DEFERRAL_OFF, promptText: {},
    });
    const deadline = (decision!.payload as { deadline: string }).deadline;
    const minutesOut = (Date.parse(deadline) - Date.now()) / 60000;
    expect(minutesOut).toBeGreaterThan(14);
    expect(minutesOut).toBeLessThanOrEqual(15);
  });

  it('never hardcodes a grace of its own — the delay always comes from the caller (#3197)', () => {
    for (const delayMinutes of [1, 5, 15, 60, 1440]) {
      const decision = decideRebootCommand({ rebootIfPending: true, windowActive: true, osType: 'windows', delayMinutes, deferral: DEFERRAL_OFF, promptText: {} });
      expect(decision).not.toBeNull();
      expect((decision as { payload: { delayMinutes: number } }).payload.delayMinutes).toBe(delayMinutes);
    }
  });
});

describe('rebootWarranted', () => {
  it('gates on rebootIfPending, window activity and OS', () => {
    expect(rebootWarranted({ rebootIfPending: true, windowActive: true, osType: 'windows' })).toBe(true);
    expect(rebootWarranted({ rebootIfPending: true, windowActive: true, osType: 'linux' })).toBe(true);
    expect(rebootWarranted({ rebootIfPending: true, windowActive: true, osType: 'macos' })).toBe(false);
    expect(rebootWarranted({ rebootIfPending: false, windowActive: true, osType: 'windows' })).toBe(false);
    expect(rebootWarranted({ rebootIfPending: true, windowActive: false, osType: 'windows' })).toBe(false);
  });

  it('agrees with decideRebootCommand on every combination', () => {
    for (const rebootIfPending of [true, false]) {
      for (const windowActive of [true, false]) {
        for (const osType of ['windows', 'linux', 'macos'] as const) {
          const gate = { rebootIfPending, windowActive, osType };
          expect(rebootWarranted(gate)).toBe(
            decideRebootCommand({ ...gate, delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} }) !== null,
          );
        }
      }
    }
  });
});

describe('processRebootCandidate', () => {
  const winDevice = {
    id: 'dev-1', orgId: 'org-1', osType: 'windows' as const,
    hostname: 'WIN-01', uptimeSeconds: 3600,
  };
  const linuxDevice = {
    id: 'dev-2', orgId: 'org-1', osType: 'linux' as const,
    hostname: 'lnx-01', uptimeSeconds: 3600,
  };

  type Deps = NonNullable<Parameters<typeof processRebootCandidate>[1]>;

  function makeDeps(overrides: Partial<Deps> = {}): Deps {
    return {
      resolveMaintenanceConfigForDevice: vi.fn().mockResolvedValue({ rebootIfPending: true }),
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: true }),
      lockRebootDecision: vi.fn().mockResolvedValue(undefined),
      hasRecentRebootCommand: vi.fn().mockResolvedValue(false),
      queueCommandForExecution: vi.fn().mockResolvedValue({ command: { id: 'cmd-1' } }),
      resolveRebootPlan: vi.fn().mockResolvedValue({ delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} }),
      rebootWarranted,
      decideRebootCommand,
      runAfterCommit: vi.fn(),
      ...overrides,
    } as unknown as Deps;
  }

  it('issues the decided command and passes expectedOrgId', async () => {
    const deps = makeDeps();
    const res = await processRebootCandidate(winDevice, deps);
    expect(res.issued).toBe(true);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-1',
      'schedule_reboot',
      expect.objectContaining({ delayMinutes: POLICY_DELAY, source: 'maintenance_window' }),
      { expectedOrgId: 'org-1', deferDelivery: true },
    );
  });

  it('issues schedule_reboot with the policy grace on Linux (#9181)', async () => {
    const deps = makeDeps();
    const res = await processRebootCandidate(linuxDevice, deps);
    expect(res.issued).toBe(true);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-2',
      'schedule_reboot',
      expect.objectContaining({ delayMinutes: POLICY_DELAY, source: 'maintenance_window' }),
      { expectedOrgId: 'org-1', deferDelivery: true },
    );
  });

  it('carries the policy prompt text and deferral budget to a Linux device (#9181)', async () => {
    const deps = makeDeps({
      resolveRebootPlan: vi.fn().mockResolvedValue({
        delayMinutes: POLICY_DELAY,
        deferral: { allowDeferral: true, maxDeferrals: 2, deferralMinutes: 30 },
        promptText: { title: 'Restart soon', body: 'Save your work', button: 'OK' },
      }),
    } as never);
    await processRebootCandidate(linuxDevice, deps);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-2',
      'schedule_reboot',
      expect.objectContaining({
        allowDeferral: true, maxDeferrals: 2, deferralMinutes: 30,
        promptTitle: 'Restart soon', promptBody: 'Save your work', promptButton: 'OK',
      }),
      { expectedOrgId: 'org-1', deferDelivery: true },
    );
  });

  it('skips when no maintenance policy applies', async () => {
    const deps = makeDeps({
      resolveMaintenanceConfigForDevice: vi.fn().mockResolvedValue(null),
    } as never);
    const res = await processRebootCandidate(winDevice, deps);
    expect(res).toEqual({ issued: false, reason: 'no-maintenance-policy' });
    expect(deps.queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('skips (dedup) when a recent reboot command exists', async () => {
    const deps = makeDeps({
      hasRecentRebootCommand: vi.fn().mockResolvedValue(true),
    } as never);
    const res = await processRebootCandidate(winDevice, deps);
    expect(res).toEqual({ issued: false, reason: 'recent-reboot-command' });
    expect(deps.queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('does not issue when the device is offline (queue returns error), and returns the error as reason', async () => {
    const errorMsg = 'Device is offline, cannot execute command';
    const deps = makeDeps({
      queueCommandForExecution: vi.fn().mockResolvedValue({ error: errorMsg }),
    } as never);
    const res = await processRebootCandidate(winDevice, deps);
    expect(res.issued).toBe(false);
    expect(res.reason).toBe(errorMsg);
  });

  // #8022 (BREEZE-45): a refused dispatch used to be reported as
  // `captureException(new Error(<message with the device id and reason>))`.
  // scrubEvent rewrites every exception value to '[redacted]' and drops
  // untagged context, so production saw only a contentless "Error" whose top
  // frame was processRebootCandidate — read as a throw, when the sweep had in
  // fact reported a refusal and moved on. The refusal must arrive as a warning
  // whose only content is bounded, allowlisted tags.
  it('reports a refused dispatch as a tagged warning, not a contentless exception (#8022)', async () => {
    const deps = makeDeps({
      queueCommandForExecution: vi.fn().mockResolvedValue({
        error: 'TRUST_PROBATION',
        trust: { capability: 'device_execute', reason: 'probation_default_deny' },
        refusal: 'trust_denied',
      }),
    } as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await processRebootCandidate(winDevice, deps);

      expect(res).toEqual({ issued: false, reason: 'TRUST_PROBATION' });
      expect(captureException).not.toHaveBeenCalled();
      expect(captureMessage).toHaveBeenCalledTimes(1);
      expect(captureMessage).toHaveBeenCalledWith('[MaintenanceReboot] reboot dispatch refused', {
        eventCode: 'maintenance_reboot_dispatch_refused',
        level: 'warning',
        tags: { org_id: 'org-1', command_dispatch_refusal: 'trust_denied' },
      });
      // The unbounded detail (device id, full reason) stays on the console line.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dev-1'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('TRUST_PROBATION'));
    } finally {
      warn.mockRestore();
    }
  });

  it('tags a refusal that carries no class as unclassified rather than dropping the tag (#8022)', async () => {
    const deps = makeDeps({
      queueCommandForExecution: vi.fn().mockResolvedValue({ error: 'something new' }),
    } as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processRebootCandidate(winDevice, deps);

      expect(captureMessage).toHaveBeenCalledWith(
        '[MaintenanceReboot] reboot dispatch refused',
        expect.objectContaining({
          tags: { org_id: 'org-1', command_dispatch_refusal: 'unclassified' },
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('a tenant that is not active is a quiet skip: no warning line, no tracker event, and the next device is still issued', async () => {
    const refusedDevice = { ...winDevice, id: 'dev-refused', orgId: 'org-off' };
    const depsFor = (device: { id: string }) => makeDeps({
      queueCommandForExecution: vi.fn().mockResolvedValue(
        device.id === 'dev-refused'
          ? { error: 'Organization or partner is not active', refusal: 'tenant_inactive' }
          : { command: { id: 'cmd-1' } },
      ),
    } as never);
    const process = vi.fn((device: typeof winDevice) => processRebootCandidate(device, depsFor(device)));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runMaintenanceRebootSweep({
        getRebootCandidates: vi.fn().mockResolvedValue([refusedDevice, linuxDevice]),
        processRebootCandidate: process,
        emitRebootPendingAlert: vi.fn().mockResolvedValue(null),
        loadOldestRebootRequiredSince: vi.fn().mockResolvedValue(null),
        resolveClearedRebootPendingAlerts: vi.fn().mockResolvedValue(0),
        loadQuietCandidateSettings: vi.fn().mockResolvedValue(new Map()),
      } as never);

      expect(result).toEqual({ issued: 1, checked: 2 });
      expect(process).toHaveBeenNthCalledWith(2, linuxDevice);
      await expect(process.mock.results[0]!.value).resolves.toEqual({
        issued: false,
        reason: 'Organization or partner is not active',
      });
      expect(warn).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('dev-refused'));
    } finally {
      warn.mockRestore();
      debug.mockRestore();
      log.mockRestore();
    }
  });

  // #13202: the device's patch policy suspends BitLocker before restarts and
  // its agent is too old to. Expected on every sweep until the agent updates,
  // so it is a quiet skip like an inactive tenant, never a tracker event.
  it('an agent too old to suspend BitLocker is a quiet skip: no warning line, no tracker event', async () => {
    const deps = makeDeps({
      queueCommandForExecution: vi.fn().mockResolvedValue({
        error: 'agent too old', refusal: 'bitlocker_agent_too_old',
      }),
    } as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      await expect(processRebootCandidate(winDevice, deps)).resolves.toEqual({ issued: false, reason: 'agent too old' });
      expect(warn).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(expect.stringContaining(winDevice.id));
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });

  it('skips without issuing when the maintenance window is not active (M3)', async () => {
    const deps = makeDeps({
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: false }),
    } as never);
    const res = await processRebootCandidate(winDevice, deps);
    expect(res).toEqual({ issued: false, reason: 'no-action' });
    expect(deps.queueCommandForExecution).not.toHaveBeenCalled();
  });

  // The policy lookup is a hierarchy walk per device, and this sweep runs over
  // the whole online fleet every ten minutes. It must not fire for devices that
  // are not about to reboot anyway.
  it('does not resolve the reboot delay when no reboot is warranted', async () => {
    const deps = makeDeps({
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: false }),
    } as never);
    await processRebootCandidate(winDevice, deps);
    expect(deps.resolveRebootPlan).not.toHaveBeenCalled();
  });

  it('does not resolve the reboot delay when the dedup guard suppresses the dispatch', async () => {
    const deps = makeDeps({
      hasRecentRebootCommand: vi.fn().mockResolvedValue(true),
    } as never);
    await processRebootCandidate(winDevice, deps);
    expect(deps.resolveRebootPlan).not.toHaveBeenCalled();
  });

  // #3207: the fan-out that actually matters. The policy is resolved per
  // device; if the worker dropped the deferral half of the plan on the floor,
  // an enabled policy would silently never reach the endpoint.
  it('threads the resolved deferral budget onto the dispatched payload', async () => {
    const deps = makeDeps({
      resolveRebootPlan: vi.fn().mockResolvedValue({
        delayMinutes: 15,
        deferral: { allowDeferral: true, maxDeferrals: 2, deferralMinutes: 30 },
        promptText: {},
      }),
    } as never);
    await processRebootCandidate(winDevice, deps);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-1', 'schedule_reboot',
      expect.objectContaining({ allowDeferral: true, maxDeferrals: 2, deferralMinutes: 30 }),
      { expectedOrgId: 'org-1', deferDelivery: true },
    );
  });

  // #8030: same fan-out risk for the restart-prompt text.
  it('threads the resolved restart-prompt text onto the dispatched payload', async () => {
    const deps = makeDeps({
      resolveRebootPlan: vi.fn().mockResolvedValue({
        delayMinutes: 15,
        deferral: DEFERRAL_OFF,
        promptText: { title: 'Neustart', body: 'In {{countdown}}', button: 'Jetzt' },
      }),
    } as never);
    await processRebootCandidate(winDevice, deps);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-1', 'schedule_reboot',
      expect.objectContaining({ promptTitle: 'Neustart', promptBody: 'In {{countdown}}', promptButton: 'Jetzt' }),
      { expectedOrgId: 'org-1', deferDelivery: true },
    );
  });

  it('caps the deadline at the close of the maintenance window it fired inside', async () => {
    const windowEndsAt = new Date(Date.now() + 20 * 60_000);
    const deps = makeDeps({
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: true, windowEndsAt }),
      resolveRebootPlan: vi.fn().mockResolvedValue({
        delayMinutes: 5,
        deferral: { allowDeferral: true, maxDeferrals: 4, deferralMinutes: 60 },
        promptText: {},
      }),
    } as never);
    await processRebootCandidate(winDevice, deps);
    const payload = vi.mocked(deps.queueCommandForExecution).mock.calls[0]![2] as { deadline: string };
    expect(Date.parse(payload.deadline)).toBeLessThanOrEqual(windowEndsAt.getTime());
  });

  it('resolves the policy exactly once per dispatched device', async () => {
    const deps = makeDeps();
    await processRebootCandidate(winDevice, deps);
    expect(deps.resolveRebootPlan).toHaveBeenCalledTimes(1);
  });

  it('resolves the delay per device, so two devices can get different graces', async () => {
    const deps = makeDeps({
      resolveRebootPlan: vi.fn(async (id: string) => ({ delayMinutes: id === 'dev-1' ? 30 : 5, deferral: DEFERRAL_OFF, promptText: {} })),
    } as never);
    await processRebootCandidate(winDevice, deps);
    await processRebootCandidate(linuxDevice, deps);
    expect(deps.queueCommandForExecution).toHaveBeenNthCalledWith(
      1, 'dev-1', 'schedule_reboot', expect.objectContaining({ delayMinutes: 30 }), { expectedOrgId: 'org-1', deferDelivery: true },
    );
    expect(deps.queueCommandForExecution).toHaveBeenNthCalledWith(
      2, 'dev-2', 'schedule_reboot', expect.objectContaining({ delayMinutes: 5 }), { expectedOrgId: 'org-1', deferDelivery: true },
    );
  });

  it('falls back to the shared default when the device has no patch policy', async () => {
    const deps = makeDeps({
      resolveRebootPlan: vi.fn().mockResolvedValue({ delayMinutes: DEFAULT_REBOOT_DELAY_MINUTES, deferral: DEFERRAL_OFF, promptText: {} }),
    } as never);
    await processRebootCandidate(winDevice, deps);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-1', 'schedule_reboot',
      expect.objectContaining({ delayMinutes: DEFAULT_REBOOT_DELAY_MINUTES }),
      { expectedOrgId: 'org-1', deferDelivery: true },
    );
    // The old hardcoded patch-path value warned nobody; the shared default must
    // be high enough to reach the agent's warning ladder.
    expect(DEFAULT_REBOOT_DELAY_MINUTES).toBeGreaterThan(5);
  });
});

describe('runMaintenanceRebootSweep', () => {
  const candidate1 = {
    id: 'dev-1', orgId: 'org-1', osType: 'linux' as const,
    hostname: 'HOST-1', uptimeSeconds: 10 * 86400,
  };
  const candidate2 = {
    id: 'dev-2', orgId: 'org-1', osType: 'linux' as const,
    hostname: 'HOST-2', uptimeSeconds: 10 * 86400,
  };

  function makeSweepDeps(overrides: Partial<Parameters<typeof runMaintenanceRebootSweep>[0]> = {}) {
    return {
      getRebootCandidates: vi.fn().mockResolvedValue([candidate1, candidate2]),
      processRebootCandidate: vi.fn().mockResolvedValue({ issued: false, reason: 'no-action' }),
      emitRebootPendingAlert: vi.fn().mockResolvedValue(null),
      loadOldestRebootRequiredSince: vi.fn().mockResolvedValue(null),
      resolveClearedRebootPendingAlerts: vi.fn().mockResolvedValue(0),
      loadQuietCandidateSettings: vi.fn().mockResolvedValue(new Map()),
      ...overrides,
    };
  }

  // A restarted device reports pending_reboot = false and so is never a
  // candidate again; the sweep must still clear its open alert.
  it('resolves cleared reboot-pending alerts on every tick, even with no candidates', async () => {
    const deps = makeSweepDeps({ getRebootCandidates: vi.fn().mockResolvedValue([]) });

    await runMaintenanceRebootSweep(deps);

    expect(deps.resolveClearedRebootPendingAlerts).toHaveBeenCalledTimes(1);
  });

  it('a resolver throw is reported and does not stop the candidate loop', async () => {
    const boom = new Error('resolve boom');
    const deps = makeSweepDeps({
      resolveClearedRebootPendingAlerts: vi.fn().mockRejectedValue(boom),
      processRebootCandidate: vi.fn().mockResolvedValue({ issued: true, reason: 'issued' }),
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runMaintenanceRebootSweep(deps);

      expect(result).toEqual({ issued: 2, checked: 2 });
      expect(captureException).toHaveBeenCalledWith(boom, undefined, {
        worker: 'maintenanceRebootWorker',
        stage: 'resolve-cleared-alerts',
      });
    } finally {
      errSpy.mockRestore();
    }
  });

  it('isolates per-device errors so a throw on one device does not abort others', async () => {
    const result = await runMaintenanceRebootSweep(
      makeSweepDeps({
        processRebootCandidate: vi.fn()
          .mockRejectedValueOnce(new Error('boom'))
          .mockResolvedValueOnce({ issued: true, reason: 'issued' }),
      }),
    );
    expect(result).toEqual({ issued: 1, checked: 2 });
  });

  // #8022: a throw on one candidate is caught, logged with its device id and
  // reported with tags that survive scrubEvent; the candidates after it are
  // still processed in the same tick.
  it('reports a per-device throw with worker + org tags and still processes the next candidate (#8022)', async () => {
    const boom = new Error('boom');
    const otherOrgCandidate = { ...candidate2, orgId: 'org-2' };
    const deps = makeSweepDeps({
      getRebootCandidates: vi.fn().mockResolvedValue([candidate1, otherOrgCandidate]),
      processRebootCandidate: vi.fn()
        .mockRejectedValueOnce(boom)
        .mockResolvedValueOnce({ issued: true, reason: 'issued' }),
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runMaintenanceRebootSweep(deps);

      expect(result).toEqual({ issued: 1, checked: 2 });
      expect(deps.processRebootCandidate).toHaveBeenNthCalledWith(2, otherOrgCandidate);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(boom, undefined, {
        worker: 'maintenanceRebootWorker',
        org_id: 'org-1',
      });
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('dev-1'), boom);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('calls the reboot-pending emitter for a non-issued candidate with the right args', async () => {
    const deps = makeSweepDeps({
      getRebootCandidates: vi.fn().mockResolvedValue([candidate1]),
      processRebootCandidate: vi.fn().mockResolvedValue({ issued: false, reason: 'no-action' }),
      loadOldestRebootRequiredSince: vi.fn().mockResolvedValue(null),
    });

    await runMaintenanceRebootSweep(deps);

    expect(deps.loadOldestRebootRequiredSince).toHaveBeenCalledWith('dev-1', 'org-1');
    expect(deps.emitRebootPendingAlert).toHaveBeenCalledTimes(1);
    expect(deps.emitRebootPendingAlert).toHaveBeenCalledWith({
      orgId: 'org-1',
      deviceId: 'dev-1',
      hostname: 'HOST-1',
      uptimeSeconds: 10 * 86400,
      oldestRebootRequiredSince: null,
    });
  });

  it('skips the patch-history read for a device up for less than the threshold (it cannot alert)', async () => {
    const deps = makeSweepDeps({
      getRebootCandidates: vi.fn().mockResolvedValue([{ ...candidate1, uptimeSeconds: 3600 }]),
    });

    await runMaintenanceRebootSweep(deps);

    expect(deps.loadOldestRebootRequiredSince).not.toHaveBeenCalled();
    expect(deps.emitRebootPendingAlert).toHaveBeenCalledWith(expect.objectContaining({ uptimeSeconds: 3600, oldestRebootRequiredSince: null }));
  });

  it('does not call the reboot-pending emitter for an issued candidate', async () => {
    const deps = makeSweepDeps({
      getRebootCandidates: vi.fn().mockResolvedValue([candidate1]),
      processRebootCandidate: vi.fn().mockResolvedValue({ issued: true, reason: 'issued' }),
    });

    await runMaintenanceRebootSweep(deps);

    expect(deps.emitRebootPendingAlert).not.toHaveBeenCalled();
    expect(deps.loadOldestRebootRequiredSince).not.toHaveBeenCalled();
  });

  it('an emitter throw does not stop the sweep', async () => {
    const deps = makeSweepDeps({
      getRebootCandidates: vi.fn().mockResolvedValue([candidate1, candidate2]),
      processRebootCandidate: vi.fn().mockResolvedValue({ issued: false, reason: 'no-action' }),
      emitRebootPendingAlert: vi.fn().mockRejectedValue(new Error('alert boom')),
    });

    const result = await runMaintenanceRebootSweep(deps);

    expect(result).toEqual({ issued: 0, checked: 2 });
    expect(deps.emitRebootPendingAlert).toHaveBeenCalledTimes(2);
  });

  it('never dispatches a reboot off the back of the alert path — it only reads and alerts', async () => {
    const deps = makeSweepDeps({
      getRebootCandidates: vi.fn().mockResolvedValue([candidate1]),
      processRebootCandidate: vi.fn().mockResolvedValue({ issued: false, reason: 'no-action' }),
    });

    await runMaintenanceRebootSweep(deps);

    // processRebootCandidate is the only thing allowed to issue commands, and
    // it already reported it did not. The emitter/loader stubs above prove
    // nothing else in the sweep did either.
    expect(deps.processRebootCandidate).toHaveBeenCalledTimes(1);
  });
});

// The bulk read only ever rules a device out. Every other answer, or none,
// leaves the device to the per-device path.
describe('runMaintenanceRebootSweep — bulk rule-out', () => {
  const device = (id: string) => ({ id, orgId: 'org-1', osType: 'windows' as const, hostname: id, uptimeSeconds: 60 });
  const rebooting = { rebootIfPending: true } as never;
  const sweep = async (ids: string[], loadQuietCandidateSettings: (batch: ReadonlyArray<{ id: string }>) => Promise<Map<string, never>>) => {
    const processRebootCandidate = vi.fn().mockResolvedValue({ issued: true, reason: 'issued' });
    const result = await runMaintenanceRebootSweep({
      getRebootCandidates: vi.fn().mockResolvedValue(ids.map(device)),
      processRebootCandidate,
      emitRebootPendingAlert: vi.fn().mockResolvedValue(null),
      loadOldestRebootRequiredSince: vi.fn().mockResolvedValue(null),
      resolveClearedRebootPendingAlerts: vi.fn().mockResolvedValue(0),
      loadQuietCandidateSettings: loadQuietCandidateSettings as never,
    });
    return { result, processed: processRebootCandidate.mock.calls.map(([d]) => d.id) };
  };
  const windowOpen = (active: boolean) => vi.mocked(isInMaintenanceWindow).mockReturnValue({ active } as never);

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(isInMaintenanceWindow).mockReset();
    vi.restoreAllMocks();
  });

  it('passes over a device with no policy, a closed window or reboots off, and still counts it', async () => {
    windowOpen(false);
    const closed = await sweep(['no-policy', 'closed'], async () => new Map([['no-policy', null as never], ['closed', rebooting]]));
    expect(closed).toEqual({ result: { issued: 0, checked: 2 }, processed: [] });
    windowOpen(true);
    const off = await sweep(['off'], async () => new Map([['off', { rebootIfPending: false } as never]]));
    expect(off.processed).toEqual([]);
  });

  it('processes a device whose window is open, and one the bulk read does not answer for', async () => {
    windowOpen(true);
    const { result, processed } = await sweep(['open', 'missing'], async () => new Map([['open', rebooting]]));
    expect(processed).toEqual(['open', 'missing']);
    expect(result).toEqual({ issued: 2, checked: 2 });
  });

  it('sees a window that opens after the bulk read', async () => {
    vi.mocked(isInMaintenanceWindow).mockReturnValueOnce({ active: false } as never).mockReturnValue({ active: true } as never);
    const { processed } = await sweep(['before', 'after'], async () => new Map([['before', rebooting], ['after', rebooting]]));
    expect(processed).toEqual(['after']);
  });

  it('a failed bulk read is reported and its batch is processed per device; the next batch is read again', async () => {
    const ids = Array.from({ length: 501 }, (_, n) => `dev-${n}`);
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
      .mockResolvedValue(new Map([['dev-500', null]]));
    const { result, processed } = await sweep(ids, load);
    expect(load.mock.calls.map(([batch]) => batch.length)).toEqual([500, 1]);
    expect(processed).toEqual(ids.slice(0, 500));
    expect(result).toEqual({ issued: 500, checked: 501 });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), undefined, {
      worker: 'maintenanceRebootWorker', stage: 'bulk-rule-out',
    });
  });
});

describe('processRebootCandidate — one reboot per device across concurrent sweeps', () => {
  const device = { id: 'dev-1', orgId: 'org-1', osType: 'windows' as const, hostname: 'WIN-01', uptimeSeconds: 3600 };
  type Deps = NonNullable<Parameters<typeof processRebootCandidate>[1]>;

  /**
   * A per-device lock held until the caller's transaction ends, and a command
   * table both sweeps read and write. `transaction` runs one candidate the way
   * the sweep does: lock and writes inside, release at the end.
   */
  function makeWorld() {
    const commands: string[] = [];
    let held: Promise<void> | null = null;
    let release: (() => void) | null = null;
    const pendingRelease: Array<() => void> = [];
    const deps = (afterCommit: Array<() => unknown>): Deps => ({
      resolveMaintenanceConfigForDevice: vi.fn().mockResolvedValue({ rebootIfPending: true }),
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: true }),
      lockRebootDecision: vi.fn(async () => {
        while (held) await held;
        held = new Promise<void>((resolve) => { release = resolve; });
        const mine = release!;
        pendingRelease.push(() => { held = null; mine(); });
      }),
      hasRecentRebootCommand: vi.fn(async () => {
        await Promise.resolve();
        return commands.length > 0;
      }),
      queueCommandForExecution: vi.fn(async () => {
        await Promise.resolve();
        commands.push('schedule_reboot');
        return { command: { id: `cmd-${commands.length}` }, deliver: vi.fn() };
      }),
      resolveRebootPlan: vi.fn().mockResolvedValue({ delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} }),
      rebootWarranted,
      decideRebootCommand,
      runAfterCommit: (_label: string, work: () => unknown) => { afterCommit.push(work); },
    } as unknown as Deps);
    async function transaction() {
      const afterCommit: Array<() => unknown> = [];
      try {
        return await processRebootCandidate(device, deps(afterCommit));
      } finally {
        pendingRelease.shift()?.();
      }
    }
    return { commands, transaction };
  }

  it('two sweeps that start together issue one reboot', async () => {
    const world = makeWorld();
    const results = await Promise.all([world.transaction(), world.transaction()]);
    expect(world.commands).toHaveLength(1);
    expect(results.map((r) => r.issued).sort()).toEqual([false, true]);
    expect(results.find((r) => !r.issued)?.reason).toBe('recent-reboot-command');
  });

  it('a sweep that runs after another has committed issues nothing more', async () => {
    const world = makeWorld();
    const first = await world.transaction();
    const second = await world.transaction();
    expect(first.issued).toBe(true);
    expect(second).toEqual({ issued: false, reason: 'recent-reboot-command' });
    expect(world.commands).toHaveLength(1);
  });

  it('takes the device lock before reading for a recent reboot', async () => {
    const order: string[] = [];
    const deps = {
      resolveMaintenanceConfigForDevice: vi.fn().mockResolvedValue({ rebootIfPending: true }),
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: true }),
      lockRebootDecision: vi.fn(async () => { order.push('lock'); }),
      hasRecentRebootCommand: vi.fn(async () => { order.push('read'); return false; }),
      queueCommandForExecution: vi.fn().mockResolvedValue({ command: { id: 'cmd-1' } }),
      resolveRebootPlan: vi.fn().mockResolvedValue({ delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} }),
      rebootWarranted,
      decideRebootCommand,
      runAfterCommit: vi.fn(),
    } as unknown as Deps;
    await processRebootCandidate(device, deps);
    expect(order).toEqual(['lock', 'read']);
    expect(deps.lockRebootDecision).toHaveBeenCalledWith('dev-1');
  });
});

describe('processRebootCandidate — the reboot reaches the agent only after commit', () => {
  const device = { id: 'dev-1', orgId: 'org-1', osType: 'windows' as const, hostname: 'WIN-01', uptimeSeconds: 3600 };
  type Deps = NonNullable<Parameters<typeof processRebootCandidate>[1]>;

  function makeDeps(afterCommit: Array<() => unknown>, socketSend: () => void): Deps {
    return {
      resolveMaintenanceConfigForDevice: vi.fn().mockResolvedValue({ rebootIfPending: true }),
      isInMaintenanceWindow: vi.fn().mockReturnValue({ active: true }),
      lockRebootDecision: vi.fn(async () => {}),
      hasRecentRebootCommand: vi.fn().mockResolvedValue(false),
      // The queue pushes at once unless asked to defer the push.
      queueCommandForExecution: vi.fn(async (_d: string, _t: string, _p: unknown, opts: { deferDelivery?: boolean }) => {
        if (!opts.deferDelivery) {
          socketSend();
          return { command: { id: 'cmd-1' }, delivery: 'delivered' };
        }
        return { command: { id: 'cmd-1' }, delivery: 'queued_live', deliver: async () => socketSend() };
      }),
      resolveRebootPlan: vi.fn().mockResolvedValue({ delayMinutes: POLICY_DELAY, deferral: DEFERRAL_OFF, promptText: {} }),
      rebootWarranted,
      decideRebootCommand,
      runAfterCommit: (_label: string, work: () => unknown) => { afterCommit.push(work); },
    } as unknown as Deps;
  }

  it('queues with a deferred push and registers the push to run after commit', async () => {
    const afterCommit: Array<() => unknown> = [];
    const socketSend = vi.fn();
    const deps = makeDeps(afterCommit, socketSend);

    const res = await processRebootCandidate(device, deps);

    expect(res.issued).toBe(true);
    expect(deps.queueCommandForExecution).toHaveBeenCalledWith(
      'dev-1', 'schedule_reboot', expect.anything(), { expectedOrgId: 'org-1', deferDelivery: true },
    );
    expect(socketSend).not.toHaveBeenCalled();
    for (const work of afterCommit) await work();
    expect(socketSend).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the candidate transaction rolls back', async () => {
    const afterCommit: Array<() => unknown> = [];
    const socketSend = vi.fn();
    await processRebootCandidate(device, makeDeps(afterCommit, socketSend));
    afterCommit.length = 0; // rollback drops the registered push
    expect(socketSend).not.toHaveBeenCalled();
  });
});
