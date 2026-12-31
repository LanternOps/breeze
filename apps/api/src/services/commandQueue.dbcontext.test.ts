/**
 * commandQueue DB-context scoping for the background dispatch entry point
 * (#4150, #1105 class).
 *
 * `executeCommand` needs an RLS context for its PRECHECK (the `devices` SELECT
 * and `assertDeviceExecuteAllowed`) and then runs the queue/dispatch/poll
 * phase inside `runOutsideDbContext`. That inner escape exits the
 * AsyncLocalStorage so `db` resolves to the bare pool — but it CANNOT release
 * an outer `withDbAccessContext` transaction's pooled connection. A background
 * caller that opened a system context just to satisfy the precheck therefore
 * pinned a connection idle-in-transaction for the whole `waitForCommandResult`
 * poll (up to 30s). That is what #4150 fixes.
 *
 * `executeCommandWithSystemPrecheck` is the depth-0-safe entry point: it opens
 * a SHORT system context for the precheck, closes it, and only then queues,
 * dispatches and waits.
 *
 * The `runOutsideDbContext` mock below is a depth-PRESERVING passthrough on
 * purpose — modelling it as a depth reset would make this suite pass against
 * the very bug it exists for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { ctxState, dbState, partnerTrustMocks, agentWsMocks, commandDispatchMocks, sentryMocks } = vi.hoisted(() => ({
  ctxState: { depth: 0, events: [] as string[], ambient: undefined as { scope: string } | undefined },
  dbState: {
    deviceRows: [] as unknown[],
    commandRows: [] as unknown[],
    insertedCommand: null as Record<string, unknown> | null,
  },
  partnerTrustMocks: { assertDeviceExecuteAllowed: vi.fn(async () => undefined) },
  agentWsMocks: { sendCommandToAgent: vi.fn(), isAgentConnected: vi.fn(() => true) },
  commandDispatchMocks: {
    claimPendingCommandForDelivery: vi.fn(),
    releaseClaimedCommandDelivery: vi.fn(async () => undefined),
  },
  sentryMocks: { captureMessage: vi.fn() },
}));

// Holding-org delivery eligibility is its own read, proven against Postgres
// in parkedCommandDelivery.integration.test.ts; kept out of this suite's
// context-depth event trace.
vi.mock('./unassignedPool/deliveryEligibility', async () => ({
  ...(await vi.importActual<typeof import('./unassignedPool/deliveryEligibility')>(
    './unassignedPool/deliveryEligibility',
  )),
  isParkedDevice: vi.fn(async () => false),
  assertCommandDeliverable: vi.fn(async () => undefined),
}));

const auditInsert = vi.hoisted(() => ({ write: async (): Promise<void> => undefined }));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        const name = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')] ?? table);
        const builder: Record<string, unknown> = {
          where: vi.fn(() => builder),
          orderBy: vi.fn(() => builder),
          limit: vi.fn(async () => {
            ctxState.events.push(`select:${name}@depth${ctxState.depth}`);
            if (name === 'devices') return dbState.deviceRows;
            if (name === 'device_commands') return dbState.commandRows;
            return [];
          }),
        };
        return builder;
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((row: Record<string, unknown>) => ({
        returning: vi.fn(async () => {
          ctxState.events.push(`insert:device_commands@depth${ctxState.depth}`);
          dbState.insertedCommand = { id: 'cmd-1', ...row };
          return [dbState.insertedCommand];
        }),
        execute: vi.fn(() => auditInsert.write()),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn(async () => []) })),
      })),
    })),
  },
  getCurrentDbAccessContext: vi.fn(() => ctxState.ambient),
  hasDbAccessContext: vi.fn(() => ctxState.ambient !== undefined),
  // Depth-preserving on purpose — see the file header.
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (ctx: unknown, fn: () => Promise<unknown>) => {
    const previous = ctxState.ambient;
    ctxState.ambient = ctx as { scope: string };
    ctxState.depth++;
    ctxState.events.push('ctx:enter');
    try {
      return await fn();
    } finally {
      ctxState.depth--;
      ctxState.events.push('ctx:exit');
      ctxState.ambient = previous;
    }
  }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    const previous = ctxState.ambient;
    ctxState.ambient = { scope: 'system' };
    ctxState.depth++;
    ctxState.events.push('ctx:enter');
    try {
      return await fn();
    } finally {
      ctxState.depth--;
      ctxState.events.push('ctx:exit');
      ctxState.ambient = previous;
    }
  }),
}));

vi.mock('../routes/agentWs', () => ({
  sendCommandToAgent: (...args: unknown[]) => {
    ctxState.events.push(`wsSend@depth${ctxState.depth}`);
    return agentWsMocks.sendCommandToAgent(...args);
  },
  isAgentConnected: (...args: unknown[]) => agentWsMocks.isAgentConnected(...(args as [])),
}));

// #4142: commandQueue pushes through the relay facade. This bridge keeps the
// agentWs mock above as the transport, so `wsSend@depth<n>` still records the
// depth at which the push happens.
vi.mock('./agentCommandRelay', async () => {
  const ws = await import('../routes/agentWs');
  return {
    dispatchCommandToAgent: async (agentId: string, frame: unknown) => (
      ws.sendCommandToAgent(agentId, frame as never) ? { status: 'sent', via: 'local' } : { status: 'offline' }
    ),
    agentReachability: async (agentId: string) => (ws.isAgentConnected(agentId) ? 'connected' : 'absent'),
    dispatchDisposition: (o: { status: string }) => (
      o.status === 'sent' ? 'delivered' : o.status === 'indeterminate' ? 'uncertain' : 'not_delivered'
    ),
  };
});

vi.mock('./commandDispatch', () => ({
  claimPendingCommandForDelivery: (...args: unknown[]) => {
    ctxState.events.push(`claim@depth${ctxState.depth}`);
    return commandDispatchMocks.claimPendingCommandForDelivery(...args);
  },
  releaseClaimedCommandDelivery: (...args: unknown[]) =>
    commandDispatchMocks.releaseClaimedCommandDelivery(...(args as [])),
}));

vi.mock('./partnerTrust.commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./partnerTrust.commands')>();
  return {
    ...actual,
    assertDeviceExecuteAllowed: async (...args: unknown[]) => {
      ctxState.events.push(`trustCheck@depth${ctxState.depth}`);
      return partnerTrustMocks.assertDeviceExecuteAllowed(...(args as []));
    },
  };
});

vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: sentryMocks.captureMessage }));
vi.mock('./backupMetrics', () => ({
  recordBackupCommandTimeout: vi.fn(),
  recordRestoreTimeout: vi.fn(),
}));

import { executeCommand, executeCommandWithCallerPrecheck, executeCommandWithSystemPrecheck } from './commandQueue';
import { wasBeforeCommand, wasInPrecheck } from './commandPhase';
import { TrustDeniedError } from './partnerTrust.commands';

const ONLINE_DEVICE = {
  id: 'device-1',
  status: 'online',
  agentId: 'agent-1',
  orgId: 'org-1',
  hostname: 'host-1',
  watchdogLastSeen: null,
  agentEdition: null,
  agentVersion: null,
  watchdogVersion: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  auditInsert.write = async () => undefined;
  ctxState.depth = 0;
  ctxState.events = [];
  ctxState.ambient = undefined;
  dbState.deviceRows = [ONLINE_DEVICE];
  dbState.insertedCommand = null;
  // First poll of waitForCommandResult sees a terminal row, so the test never
  // sleeps and the event log stays deterministic.
  dbState.commandRows = [{ id: 'cmd-1', status: 'completed', type: 'list_services', result: { status: 'completed', stdout: '{}' } }];
  agentWsMocks.sendCommandToAgent.mockReturnValue(true);
  agentWsMocks.isAgentConnected.mockReturnValue(true);
  commandDispatchMocks.claimPendingCommandForDelivery.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
});

describe('executeCommandWithSystemPrecheck (#4150/#1105)', () => {
  it('closes the precheck context BEFORE dispatching and waiting', async () => {
    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', { search: 'Spooler' }, {
      timeoutMs: 5_000,
      expectedOrgId: 'org-1',
    });

    expect(result.status).toBe('completed');
    expect(ctxState.events).toEqual([
      // Phase 1 — precheck in its OWN short system context.
      'ctx:enter',
      'select:devices@depth1',
      'trustCheck@depth1',
      'ctx:exit',
      // Phase 2 — the insert takes its own short context (device_commands is
      // system-scoped, #1375); everything that waits on the device runs at
      // depth 0 with no connection held.
      'ctx:enter',
      'insert:device_commands@depth1',
      'ctx:exit',
      'claim@depth0',
      'wsSend@depth0',
      'select:device_commands@depth0',
    ]);
    // Nothing may still be open once the call returns.
    expect(ctxState.depth).toBe(0);
    // Called correctly (depth 0), so the held-context guard must stay quiet.
    expect(sentryMocks.captureMessage).not.toHaveBeenCalled();
  });

  it('opens no context at all past the precheck when the device is missing', async () => {
    dbState.deviceRows = [];

    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });

    expect(result).toEqual({ status: 'failed', error: 'Device not found', provenance: 'no_row' });
    expect(ctxState.events).toEqual(['ctx:enter', 'select:devices@depth1', 'ctx:exit']);
    expect(agentWsMocks.sendCommandToAgent).not.toHaveBeenCalled();
  });

  // A nested withSystemDbAccessContext would check out a second pooled
  // connection while the caller's is still held, and escaping a tenant-scoped
  // caller to open a system one would run the precheck with FULL cross-tenant
  // visibility. Every ambient scope must therefore be JOINED, not nested.
  it.each(['system', 'organization', 'partner'])(
    'joins an ambient %s context instead of opening a SECOND one',
    async (scope) => {
      ctxState.ambient = { scope };
      ctxState.depth = 1;

      const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });

      expect(result.status).toBe('completed');
      // No leading ctx:enter — the precheck read is the very first event, so it
      // ran in the context that was already open.
      expect(ctxState.events[0]).toBe('select:devices@depth1');
      // Exactly one ctx:enter in the whole call, and it belongs to the dispatch
      // phase's insert (depth 2 = the ambient context plus its own), not to the
      // precheck. A second connection for the precheck would make this 2.
      expect(ctxState.events.filter((e) => e === 'ctx:enter')).toHaveLength(1);
      expect(ctxState.events).toContain('insert:device_commands@depth2');
      // The precondition is broken here and cannot be recovered from, so it
      // must be REPORTED rather than silently tolerated.
      expect(sentryMocks.captureMessage).toHaveBeenCalledTimes(1);
      expect(sentryMocks.captureMessage.mock.calls[0]![0]).toContain(
        'called from inside an existing DB access context',
      );
      // `scope` is in sentry.ts's ALLOWED_TAG_NAMES, so it survives the
      // scrubber — the varying detail must ride a tag, not the message, which
      // is the Sentry grouping key.
      expect(sentryMocks.captureMessage.mock.calls[0]![1]).toEqual({
        eventCode: 'db_operation_inside_held_context',
        tags: { scope },
      });
    },
  );

  it('throttles the Sentry capture per scope but never the console warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The throttle map is module state that outlives `vi.clearAllMocks()`, and
    // the cases above already captured for every scope. Jump the clock past the
    // window so this test starts from a known-unthrottled state, then FREEZE it
    // so the three calls below are unambiguously inside one window.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    try {
      ctxState.ambient = { scope: 'organization' };
      ctxState.depth = 1;

      await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });
      await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });
      await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });

      // The same eventCode has burned thousands of events/day off the org
      // quota when emitted per call — see the throttle's comment.
      expect(sentryMocks.captureMessage).toHaveBeenCalledTimes(1);
      // The log line carries the deviceId/type a Sentry tag cannot, so it is
      // the attribution channel and must fire every time.
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls[2]![1]).toMatchObject({ deviceId: 'device-1', scope: 'organization' });
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('surfaces a trust denial as a terminal result and dispatches nothing', async () => {
    partnerTrustMocks.assertDeviceExecuteAllowed.mockRejectedValueOnce(
      new TrustDeniedError('TRUST_PROBATION', 'probation_default_deny', 'device-1', 'list_services'),
    );

    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });

    expect(result).toEqual({
      status: 'failed',
      error: 'TRUST_PROBATION',
      trust: { capability: 'device_execute', reason: 'probation_default_deny' },
      provenance: 'no_row',
    });
    expect(ctxState.events).toEqual([
      'ctx:enter',
      'select:devices@depth1',
      'trustCheck@depth1',
      'ctx:exit',
    ]);
    expect(agentWsMocks.sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('rethrows a non-trust precheck error rather than reporting a failed command', async () => {
    partnerTrustMocks.assertDeviceExecuteAllowed.mockRejectedValueOnce(new Error('trust store unreachable'));

    await expect(
      executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' }),
    ).rejects.toThrow('trust store unreachable');
    // The context must still have closed on the throw path.
    expect(ctxState.depth).toBe(0);
    expect(agentWsMocks.sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('opens no context past the precheck when the device is offline', async () => {
    dbState.deviceRows = [{ ...ONLINE_DEVICE, status: 'offline' }];

    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, { timeoutMs: 5_000, expectedOrgId: 'org-1' });

    expect(result).toEqual({ status: 'failed', error: 'Device is offline, cannot execute command', provenance: 'no_row' });
    expect(ctxState.events).toEqual([
      'ctx:enter',
      'select:devices@depth1',
      'trustCheck@depth1',
      'ctx:exit',
    ]);
  });
});

describe('executeCommandWithCallerPrecheck (#7918)', () => {
  const CALLER_CTX = { scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'] } as never;

  it('prechecks in a SHORT context of the CALLER’s scope, then dispatches and waits holding nothing', async () => {
    const { withDbAccessContext } = await import('../db');

    const result = await executeCommandWithCallerPrecheck('device-1', 'list_services', {}, CALLER_CTX, { timeoutMs: 5_000 });

    expect(result.status).toBe('completed');
    // The precheck ran under the caller's tenant context, never system scope.
    expect(withDbAccessContext).toHaveBeenCalledWith(CALLER_CTX, expect.any(Function));
    expect(ctxState.events).toEqual([
      'ctx:enter',
      'select:devices@depth1',
      'trustCheck@depth1',
      'ctx:exit',
      'ctx:enter',
      'insert:device_commands@depth1',
      'ctx:exit',
      'claim@depth0',
      'wsSend@depth0',
      'select:device_commands@depth0',
    ]);
    expect(ctxState.depth).toBe(0);
  });

  it('reads a device outside the caller’s tenant as not found and dispatches nothing', async () => {
    dbState.deviceRows = []; // what RLS returns for another tenant's device

    const result = await executeCommandWithCallerPrecheck('device-1', 'list_services', {}, CALLER_CTX, { timeoutMs: 5_000 });

    expect(result).toEqual({ status: 'failed', error: 'Device not found', provenance: 'no_row' });
    expect(ctxState.events).toEqual(['ctx:enter', 'select:devices@depth1', 'ctx:exit']);
  });

  it('joins an ambient context instead of nesting one (plain executeCommand behaviour)', async () => {
    ctxState.ambient = { scope: 'organization' };
    const { withDbAccessContext } = await import('../db');

    await executeCommandWithCallerPrecheck('device-1', 'list_services', {}, CALLER_CTX, { timeoutMs: 5_000 });

    expect(withDbAccessContext).not.toHaveBeenCalled();
    expect(ctxState.events.slice(0, 2)).toEqual(['select:devices@depth0', 'trustCheck@depth0']);
  });
});

describe('the dispatch-time audit entry of an audited command', () => {
  const CALLER_CTX = { scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'] } as never;

  it('is written before the wait for the device starts, and does not hold up the send', async () => {
    auditInsert.write = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ctxState.events.push('audit:written');
    };
    await executeCommandWithCallerPrecheck('device-1', 'kill_process', { pid: 4 }, CALLER_CTX, { timeoutMs: 5_000 });
    // By name: the audit entry's own context is open meanwhile, and the model counts it.
    const at = (event: string) => ctxState.events.findIndex((entry) => entry.startsWith(event));
    expect(at('wsSend')).toBeGreaterThan(-1);
    expect(at('audit:written')).toBeGreaterThan(at('wsSend'));
    expect(at('select:device_commands')).toBeGreaterThan(at('audit:written'));
  });

  it('does not change the answer of the device when it cannot be written', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    auditInsert.write = async () => { throw new Error('audit down'); };
    const result = await executeCommandWithCallerPrecheck('device-1', 'kill_process', { pid: 4 }, CALLER_CTX, { timeoutMs: 5_000 });
    expect(result.status).toBe('completed');
    expect(error).toHaveBeenCalledWith('Failed to write audit log', expect.objectContaining({ commandId: 'cmd-1' }));
    error.mockRestore();
  });

  it.each(['hyperv_discover', 'mssql_discover'])('is written for %s', async (type) => {
    const write = vi.fn(async () => undefined);
    auditInsert.write = write;
    await executeCommandWithCallerPrecheck('device-1', type, {}, CALLER_CTX, { timeoutMs: 5_000 });
    expect(write).toHaveBeenCalledTimes(1);
  });
});

it('executeCommandWithCallerPrecheck marks an error of its precheck as one from before the command', async () => {
  const failure = new Error('busy');
  partnerTrustMocks.assertDeviceExecuteAllowed.mockRejectedValueOnce(failure);
  await expect(executeCommandWithCallerPrecheck(
    'device-1', 'list_services', {}, { scope: 'organization' } as never, { timeoutMs: 5_000 },
  )).rejects.toBe(failure);
  expect(wasBeforeCommand(failure)).toBe(true);
  expect(wasInPrecheck(failure)).toBe(true);
});

describe('executeCommand (unchanged by #4150)', () => {
  it('still runs its precheck in the CALLER’s context and opens none of its own', async () => {
    const result = await executeCommand('device-1', 'list_services', {}, { timeoutMs: 5_000 });

    expect(result.status).toBe('completed');
    // No leading ctx:enter/ctx:exit pair: the precheck reads at the caller's
    // depth exactly as before. Callers inside a request transaction keep
    // today's RLS-gated behaviour.
    expect(ctxState.events).toEqual([
      'select:devices@depth0',
      'trustCheck@depth0',
      'ctx:enter',
      'insert:device_commands@depth1',
      'ctx:exit',
      'claim@depth0',
      'wsSend@depth0',
      'select:device_commands@depth0',
    ]);
  });
});

/**
 * #5264 — the tenancy gate on the precheck's device lookup.
 *
 * `precheckCommandExecution` resolves the device with `WHERE devices.id = $1`
 * and no org predicate. Under `executeCommandWithSystemPrecheck` that read
 * runs in a SYSTEM scope where RLS filters nothing, so a background caller
 * holding a device id from an earlier decision (an approved intent, a queued
 * act step, a durable Operator task) could dispatch a live command into
 * whatever tenant the device now belongs to.
 *
 * These cases live in this file rather than a new one because the harness
 * above is the only mock of the precheck's `devices` SELECT that lets the row
 * disagree with the caller's org — which is the entire scenario.
 *
 * MUTATION-VERIFIED: deleting the `expectedOrgId` comparison in
 * `precheckCommandExecution` turns the first two cases red (status
 * 'completed', a device_commands row inserted) rather than leaving them
 * vacuously green.
 */
describe('precheckCommandExecution org gate (#5264)', () => {
  it('refuses the dispatch when the device has moved to another org', async () => {
    dbState.deviceRows = [{ ...ONLINE_DEVICE, orgId: 'org-2' }];

    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, {
      timeoutMs: 5_000,
      // Each refusal case below uses a DISTINCT deciding org: the Sentry
      // throttle is keyed on it and its map is module-level, so sharing one
      // org would make whichever case ran second silently miss its capture.
      expectedOrgId: 'org-decider-a',
    });

    expect(result.status).toBe('failed');
    // Indistinguishable from a genuine miss on purpose: a caller with no
    // claim on the device must not learn from the error that it still exists.
    expect(result.error).toBe('Device not found');
    // Refused BEFORE the row exists — no commandId, nothing inserted, nothing
    // sent. This is the assertion that actually proves "fail closed".
    expect(result.commandId).toBeUndefined();
    expect(dbState.insertedCommand).toBeNull();
    expect(agentWsMocks.sendCommandToAgent).not.toHaveBeenCalled();
    expect(ctxState.events).not.toContain('insert:device_commands@depth1');
  });

  it('refuses before the trust, edition and liveness gates run', async () => {
    // An OFFLINE device in another org: if the org gate ran after the
    // liveness gate, the caller would get "Device is offline" — which both
    // leaks that the id resolves and invites a retry when it comes back.
    dbState.deviceRows = [{ ...ONLINE_DEVICE, orgId: 'org-2', status: 'offline' }];

    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, {
      timeoutMs: 5_000,
      expectedOrgId: 'org-decider-b',
    });

    expect(result.error).toBe('Device not found');
    expect(partnerTrustMocks.assertDeviceExecuteAllowed).not.toHaveBeenCalled();
  });

  it('reports the refusal to Sentry under a registered event code with no device id in the tags', async () => {
    dbState.deviceRows = [{ ...ONLINE_DEVICE, orgId: 'org-2' }];

    await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, {
      timeoutMs: 5_000,
      expectedOrgId: 'org-decider-c',
    });

    expect(sentryMocks.captureMessage).toHaveBeenCalledTimes(1);
    const [, options] = sentryMocks.captureMessage.mock.calls[0] as [string, {
      eventCode: string; tags: Record<string, string>;
    }];
    expect(options.eventCode).toBe('command_dispatch_cross_tenant_refused');
    // Only allowlisted, non-identifying keys survive sentry.ts's scrubber;
    // a device id must never ride a tag at all.
    expect(Object.keys(options.tags)).toEqual(['org_id']);
    expect(options.tags.org_id).toBe('org-decider-c');
  });

  it('throttles the Sentry event per deciding org while still refusing every dispatch', async () => {
    // A durable Operator task re-reads on a schedule and a bulk org move can
    // strand many device ids at once, so the refusal is rare by design but not
    // by construction. The REFUSAL must never be throttled — only the alert.
    dbState.deviceRows = [{ ...ONLINE_DEVICE, orgId: 'org-2' }];
    const options = { timeoutMs: 5_000, expectedOrgId: 'org-decider-d' } as const;

    const first = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, options);
    const second = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, options);
    const third = await executeCommandWithSystemPrecheck('device-9', 'list_services', {}, options);

    for (const result of [first, second, third]) {
      expect(result.error).toBe('Device not found');
    }
    expect(dbState.insertedCommand).toBeNull();
    // One event for the window — the 2nd and 3rd tell an operator nothing the
    // 1st did not, and a retry loop would otherwise burn the org's quota.
    expect(sentryMocks.captureMessage).toHaveBeenCalledTimes(1);
  });

  it('dispatches normally when the device is still in the expected org', async () => {
    // Positive control: without this the three refusals above would also pass
    // against a precheck that refuses everything.
    const result = await executeCommandWithSystemPrecheck('device-1', 'list_services', {}, {
      timeoutMs: 5_000,
      expectedOrgId: 'org-1',
    });

    expect(result.status).toBe('completed');
    expect(dbState.insertedCommand).not.toBeNull();
    expect(sentryMocks.captureMessage).not.toHaveBeenCalled();
  });

  it('leaves the request path alone when no expectedOrgId is supplied', async () => {
    // `executeCommand` from a route runs inside the caller's org-scoped RLS
    // transaction, where the SELECT cannot return another tenant's row in the
    // first place. The gate must not start refusing those.
    dbState.deviceRows = [{ ...ONLINE_DEVICE, orgId: 'org-2' }];

    const result = await executeCommand('device-1', 'list_services', {}, { timeoutMs: 5_000 });

    expect(result.status).toBe('completed');
  });
});

it('executeCommand preserves a caller-supplied command ID through committed insert and result', async () => {
  const commandId = '11111111-1111-4111-8111-111111111111';
  const result = await executeCommand('device-1', 'list_services', {}, {
    commandId, preferHeartbeat: true,
  });
  expect(dbState.insertedCommand?.id).toBe(commandId);
  expect(result.commandId).toBe(commandId);
  expect(result.status).toBe('completed');
});

/**
 * A backup write command's destination is resolved at delivery, on a
 * connection of the delivery path's own — and a helper that reports brokered
 * writes is only given a write session when that connection can see the
 * command's backup job. Dispatching from inside a held context means the job
 * the caller just inserted is still uncommitted, so delivery cannot see it and
 * falls back to delivering the storage destination itself. The dispatch entry
 * points therefore refuse a backup write from inside a context, before any row
 * or socket send exists.
 */
describe('backup write dispatch requires the caller to have committed', () => {
  const WRITE_PAYLOAD = { jobId: '22222222-2222-4222-8222-222222222222', provider: 'local' };

  it.each(['mssql_backup', 'hyperv_backup'])(
    'executeCommand refuses %s from inside a held context',
    async (type) => {
      ctxState.ambient = { scope: 'organization' };
      ctxState.depth = 1;

      await expect(executeCommand('device-1', type, WRITE_PAYLOAD, { timeoutMs: 5_000 }))
        .rejects.toThrow(/after the transaction that created its backup job has committed/);
      expect(dbState.insertedCommand).toBeNull();
      expect(agentWsMocks.sendCommandToAgent).not.toHaveBeenCalled();
    },
  );

  it.each(['mssql_backup', 'hyperv_backup'])(
    'executeCommandWithSystemPrecheck refuses %s from inside a held context',
    async (type) => {
      ctxState.ambient = { scope: 'organization' };
      ctxState.depth = 1;

      await expect(executeCommandWithSystemPrecheck('device-1', type, WRITE_PAYLOAD, {
        timeoutMs: 5_000,
        expectedOrgId: 'org-1',
      })).rejects.toThrow(/after the transaction that created its backup job has committed/);
      expect(dbState.insertedCommand).toBeNull();
      expect(agentWsMocks.sendCommandToAgent).not.toHaveBeenCalled();
    },
  );

  it('dispatches a backup write from depth 0', async () => {
    // Positive control: the refusal above must not be a refusal of every
    // backup write.
    dbState.commandRows = [{ id: 'cmd-1', status: 'completed', type: 'mssql_backup', result: { status: 'completed', stdout: '{}' } }];

    const result = await executeCommandWithSystemPrecheck('device-1', 'mssql_backup', WRITE_PAYLOAD, {
      timeoutMs: 5_000,
      expectedOrgId: 'org-1',
    });

    expect(result.status).toBe('completed');
    expect(dbState.insertedCommand).toMatchObject({ type: 'mssql_backup' });
  });

  it('leaves other command types dispatched from a held context alone', async () => {
    ctxState.ambient = { scope: 'organization' };
    ctxState.depth = 1;

    const result = await executeCommand('device-1', 'list_services', {}, { timeoutMs: 5_000 });

    expect(result.status).toBe('completed');
  });
});
