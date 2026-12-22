import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { audit, auditAsync, publish, state, tryAutoPromote, dbUpdateChain, sendTrustApprovedEmail } = vi.hoisted(() => {
  const chain = {
    set: vi.fn(() => chain),
    where: vi.fn(() => chain),
    returning: vi.fn(async () => [{ id: 'p1' }]),
  };
  return {
    audit: vi.fn(async () => {}),
    auditAsync: vi.fn(async () => {}),
    publish: vi.fn(async () => 1),
    state: {
      trustState: 'probation' as 'probation' | 'trusted' | 'restricted',
      probationEnrollments: 0,
      trustReviewRequestedAt: null as Date | null,
    },
    tryAutoPromote: vi.fn(async () => false),
    dbUpdateChain: chain,
    sendTrustApprovedEmail: vi.fn(async () => 1),
  };
});

const afterExit = vi.hoisted(() => {
  const deferred: Array<{ label: string; work: () => unknown }> = [];
  const state = { hold: false };
  const register = vi.fn((label: string, work: () => unknown) => {
    if (state.hold) deferred.push({ label, work });
    else void work();
  });
  return { deferred, state, register };
});

vi.mock('./auditService', () => ({ createAuditLog: audit, createAuditLogAsync: auditAsync }));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => ({ publish })) }));
vi.mock('../config/partnerTrustMode', () => ({ partnerTrustMode: vi.fn(() => 'enforce') }));
vi.mock('../db', () => ({
  // `update` backs the real-implementation writeTrust test below; every
  // other test in this file goes through the mocked partnerTrust.repo and
  // never touches it.
  db: { update: vi.fn(() => dbUpdateChain) },
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
  runOutsideDbContext: (fn: () => unknown) => fn(),
  runAfterDbContextExit: afterExit.register,
}));
vi.mock('./partnerTrust.repo', () => ({
  readTrust: vi.fn(async () => state),
  writeTrust: vi.fn(async () => 1),
  partnerForDevice: vi.fn(async () => 'p1'),
  partnerForOrg: vi.fn(async () => 'p1'),
}));
vi.mock('./partnerTrustPromotion', () => ({ tryAutoPromote }));
vi.mock('./partnerTrustPartnerMail', () => ({ sendTrustApprovedEmail }));
vi.mock('./trustPage/servingSet', () => ({ scheduleServingRefreshForPartner: vi.fn() }));

import { Hono } from 'hono';
import { partnerTrustMode } from '../config/partnerTrustMode';
import {
  admitAgentEnrollTrust,
  evaluateCapability,
  evaluateCapabilityContinuation,
  evaluateCapabilityContinuationForState,
  GATED_COMMAND_TYPES,
  isLifecycleCommand,
  LIFECYCLE_COMMAND_TYPES,
  requireCapability,
  setTrustState,
  unresolvedPartnerDecision,
} from './partnerTrust';
import { partnerForOrg, readTrust, writeTrust } from './partnerTrust.repo';
import { scheduleServingRefreshForPartner } from './trustPage/servingSet';

function sourceFilesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFilesUnder(path);
    return entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')
      ? [path]
      : [];
  });
}

function addMatches(source: string, pattern: RegExp, commandTypes: Set<string>): void {
  for (const match of source.matchAll(pattern)) {
    const commandType = match[1];
    if (commandType) commandTypes.add(commandType);
  }
}

function dispatchedCommandTypeLiterals(): string[] {
  const srcDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const commandTypes = new Set<string>();
  let sawCommandTypesTable = false;

  for (const file of sourceFilesUnder(srcDirectory)) {
    const source = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    // Direct command queue/execution calls whose command type is a string literal.
    addMatches(
      source,
      /\b(?:queueCommand|queueCommandForExecution|executeCommand)\s*\(\s*[^,]+,\s*['"]([a-z][a-z0-9_]*)['"]/g,
      commandTypes,
    );
    // Direct agent sends with an inline command frame.
    addMatches(
      source,
      /\bsendCommandToAgent\s*\(\s*[^,]+,\s*\{[\s\S]{0,2000}?\btype\s*:\s*['"]([a-z][a-z0-9_]*)['"]/g,
      commandTypes,
    );
    // Direct deviceCommands inserts whose type is a string literal.
    addMatches(
      source,
      /\binsert\s*\(\s*deviceCommands\s*\)[\s\S]{0,2000}?\btype\s*:\s*['"]([a-z][a-z0-9_]*)['"]/g,
      commandTypes,
    );

    // #5128 moved the constants table out of commandQueue.ts into the leaf
    // module services/commandTypes.ts (commandQueue re-exports it). The scan
    // follows the DEFINITION; both filenames are accepted so folding it back
    // would not silently empty this set. `sawCommandTypesTable` keeps the
    // original guarantee — the object must remain discoverable SOMEWHERE.
    if (
      file.endsWith(`${join('services', 'commandTypes.ts')}`) ||
      file.endsWith(`${join('services', 'commandQueue.ts')}`)
    ) {
      const constants = source.match(/export const CommandTypes\s*=\s*\{([\s\S]*?)\}\s*as const/);
      if (constants) {
        sawCommandTypesTable = true;
        addMatches(constants[1] ?? '', /:\s*['"]([a-z][a-z0-9_]*)['"]/g, commandTypes);
      }
    }
  }

  expect(sawCommandTypesTable, 'CommandTypes constants object must remain discoverable').toBe(true);
  return [...commandTypes].sort();
}

function agentDispatcherCommandTypes(): { commandTypes: string[]; unresolvedConstants: string[]; files: string[] } {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const heartbeatDirectory = join(repoRoot, 'agent', 'internal', 'heartbeat');
  const toolsTypesFile = join(repoRoot, 'agent', 'internal', 'remote', 'tools', 'types.go');
  const handlerFiles = readdirSync(heartbeatDirectory)
    .filter((name) => /^handlers(?:_.*)?\.go$/.test(name) && !name.endsWith('_test.go'))
    .map((name) => join(heartbeatDirectory, name));
  const constantValues = new Map<string, string>();

  for (const file of [toolsTypesFile, ...handlerFiles]) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\b(Cmd[A-Za-z0-9_]+)\s*=\s*"([a-z][a-z0-9_]*)"/g)) {
      if (match[1] && match[2]) constantValues.set(match[1], match[2]);
    }
  }

  const referencedConstants = new Set<string>();
  const commandTypes = new Set<string>();
  for (const file of handlerFiles) {
    const source = readFileSync(file, 'utf8');
    // handlers.go contains the primary dispatcher map; handlers_*.go extend it in init().
    const registryMap = source.match(
      /var handlerRegistry\s*=\s*map\[string\]CommandHandler\s*\{([\s\S]*?)^\}/m,
    )?.[1] ?? '';
    addMatches(registryMap, /^\s*"([a-z][a-z0-9_]*)"\s*:/gm, commandTypes);
    addMatches(source, /handlerRegistry\[\s*"([a-z][a-z0-9_]*)"\s*\]/g, commandTypes);
    for (const registrySource of [registryMap, source]) {
      const pattern = registrySource === registryMap
        ? /^\s*(?:tools\.)?(Cmd[A-Za-z0-9_]+)\s*:/gm
        : /handlerRegistry\[\s*(?:tools\.)?(Cmd[A-Za-z0-9_]+)\s*\]/g;
      for (const match of registrySource.matchAll(pattern)) {
        if (match[1]) referencedConstants.add(match[1]);
      }
    }
  }

  const unresolvedConstants = [...referencedConstants]
    .filter((name) => !constantValues.has(name))
    .sort();
  for (const name of referencedConstants) {
    const commandType = constantValues.get(name);
    if (commandType) commandTypes.add(commandType);
  }

  return {
    commandTypes: [...commandTypes].sort(),
    unresolvedConstants,
    files: [toolsTypesFile, ...handlerFiles],
  };
}

beforeEach(() => {
  audit.mockClear();
  auditAsync.mockClear();
  vi.mocked(scheduleServingRefreshForPartner).mockClear();
  publish.mockClear();
  tryAutoPromote.mockClear();
  sendTrustApprovedEmail.mockClear();
  vi.mocked(writeTrust).mockClear();
  vi.mocked(writeTrust).mockResolvedValue(1);
  dbUpdateChain.set.mockClear();
  dbUpdateChain.where.mockClear();
  dbUpdateChain.returning.mockClear();
  dbUpdateChain.returning.mockResolvedValue([{ id: 'p1' }]);
  state.trustState = 'probation';
  state.probationEnrollments = 0;
  vi.mocked(partnerTrustMode).mockReturnValue('enforce');
});

describe('setTrustState', () => {
  it('publishes the new trust state after persisting it', async () => {
    const result = await setTrustState('p1', 'trusted', 'review approved', 'user-1');

    expect(result).toBe(true);
    expect(writeTrust).toHaveBeenCalledWith('p1', 'trusted', 'review approved', 'user-1');
    expect(publish).toHaveBeenCalledWith(
      'partner-trust:changed',
      JSON.stringify({ partnerId: 'p1', trustState: 'trusted' }),
    );
    expect(vi.mocked(writeTrust).mock.invocationCallOrder[0])
      .toBeLessThan(publish.mock.invocationCallOrder[0]!);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'partner.trust.promoted' }));
  });

  it('passes expectedFrom through to writeTrust when supplied', async () => {
    await setTrustState('p1', 'trusted', 'auto:settled_card_24h', null, {}, { expectedFrom: 'probation' });

    expect(writeTrust).toHaveBeenCalledWith('p1', 'trusted', 'auto:settled_card_24h', null, 'probation');
  });

  it('returns false and skips the audit row and Redis publish when the CAS affects no rows', async () => {
    vi.mocked(writeTrust).mockResolvedValueOnce(0);

    const result = await setTrustState('p1', 'trusted', 'auto:settled_card_24h', null, {}, { expectedFrom: 'probation' });

    expect(result).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(scheduleServingRefreshForPartner).not.toHaveBeenCalled();
  });

  it('refreshes the trust page serving set for the partner after a landed change', async () => {
    await setTrustState('p1', 'restricted', 'abuse', 'user-1');

    expect(scheduleServingRefreshForPartner).toHaveBeenCalledWith('p1', 'partner.trust');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'partner.trust.restricted' }));
  });

  it('a failing serving-set refresh never fails the trust-state change', async () => {
    vi.mocked(scheduleServingRefreshForPartner).mockImplementationOnce(() => { throw new Error('redis down'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(setTrustState('p1', 'restricted', 'abuse', 'user-1')).resolves.toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'partner.trust.restricted' }));
    warn.mockRestore();
  });
});

describe('trust_page_publish capability', () => {
  const ctx = { partnerId: 'p1' };
  it('denies probation (default deny) and restricted, allows trusted', () => {
    expect(evaluateCapabilityContinuationForState('trust_page_publish', ctx, { trustState: 'probation', probationEnrollments: 0 }))
      .toEqual({ allow: false, code: 'TRUST_PROBATION', capability: 'trust_page_publish', reason: 'probation_default_deny' });
    expect(evaluateCapabilityContinuationForState('trust_page_publish', ctx, { trustState: 'restricted', probationEnrollments: 0 }))
      .toEqual({ allow: false, code: 'TRUST_RESTRICTED', capability: 'trust_page_publish', reason: 'restricted' });
    expect(evaluateCapabilityContinuationForState('trust_page_publish', ctx, { trustState: 'trusted', probationEnrollments: 0 }))
      .toEqual({ allow: true });
  });

  it('emails the partner once on probation → trusted, after the audit row', async () => {
    state.trustState = 'probation';

    await setTrustState('p1', 'trusted', 'admin:promote', 'user-1');

    expect(sendTrustApprovedEmail).toHaveBeenCalledTimes(1);
    expect(sendTrustApprovedEmail).toHaveBeenCalledWith({ partnerId: 'p1' });
    expect(audit.mock.invocationCallOrder[0]).toBeLessThan(sendTrustApprovedEmail.mock.invocationCallOrder[0]!);
  });

  it('sends the approval email via runAfterDbContextExit, not inline', async () => {
    state.trustState = 'probation';
    afterExit.state.hold = true;
    try {
      await setTrustState('p1', 'trusted', 'admin:promote', 'user-1');

      expect(sendTrustApprovedEmail).not.toHaveBeenCalled();
      expect(afterExit.deferred.map((d) => d.label)).toEqual(['partnerTrust.approvedEmail']);
      await afterExit.deferred[0]!.work();
      expect(sendTrustApprovedEmail).toHaveBeenCalledWith({ partnerId: 'p1' });
    } finally {
      afterExit.state.hold = false;
      afterExit.deferred.length = 0;
    }
  });

  it('emails the partner on the auto-promotion CAS path too', async () => {
    state.trustState = 'probation';

    await setTrustState('p1', 'trusted', 'auto:settled_card_24h', null, {}, { expectedFrom: 'probation' });

    expect(sendTrustApprovedEmail).toHaveBeenCalledWith({ partnerId: 'p1' });
  });

  it('does not email when the CAS loses', async () => {
    state.trustState = 'probation';
    vi.mocked(writeTrust).mockResolvedValueOnce(0);

    await setTrustState('p1', 'trusted', 'auto:settled_card_24h', null, {}, { expectedFrom: 'probation' });

    expect(sendTrustApprovedEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['restricted', 'trusted'],
    ['trusted', 'trusted'],
    ['probation', 'restricted'],
    ['probation', 'probation'],
    ['trusted', 'probation'],
  ] as const)('does not email on %s → %s', async (from, to) => {
    state.trustState = from;

    const result = await setTrustState('p1', to, 'admin:change', 'user-1');

    expect(result).toBe(true);
    expect(sendTrustApprovedEmail).not.toHaveBeenCalled();
  });

  it('still resolves true and keeps the audit row when the send rejects', async () => {
    state.trustState = 'probation';
    sendTrustApprovedEmail.mockRejectedValueOnce(new Error('smtp down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(setTrustState('p1', 'trusted', 'admin:promote', 'user-1')).resolves.toBe(true);

    expect(audit).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[partnerTrust]'), expect.anything());
    warn.mockRestore();
  });
});

describe('partnerTrust.repo writeTrust (real implementation)', () => {
  it('affects zero rows when expectedFrom no longer matches the stored trust_state', async () => {
    const { writeTrust: realWriteTrust } = await vi.importActual<typeof import('./partnerTrust.repo')>('./partnerTrust.repo');
    dbUpdateChain.returning.mockResolvedValueOnce([]);

    const affected = await realWriteTrust('p1', 'trusted', 'auto:settled_card_24h', null, 'probation');

    expect(affected).toBe(0);
    expect(dbUpdateChain.where).toHaveBeenCalled();
  });

  it('affects one row when the CAS condition matches', async () => {
    const { writeTrust: realWriteTrust } = await vi.importActual<typeof import('./partnerTrust.repo')>('./partnerTrust.repo');
    dbUpdateChain.returning.mockResolvedValueOnce([{ id: 'p1' }]);

    const affected = await realWriteTrust('p1', 'trusted', 'auto:settled_card_24h', null, 'probation');

    expect(affected).toBe(1);
  });
});

describe('evaluateCapability', () => {
  it.each(['remote_control', 'device_execute', 'installer_distribute', 'custom_sending_domain'] as const)(
    'denies %s in probation',
    async (cap) => {
      const d = await evaluateCapability(cap, { partnerId: 'p1' });
      expect(d).toMatchObject({ allow: false, code: 'TRUST_PROBATION', capability: cap });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({
        action: 'partner.trust.capability_denied',
      }));
    },
  );

  it('gates notify_user under device_execute for a probation partner but lets lifecycle script_cancel through (#8741)', async () => {
    // Call site: commandQueue -> assertDeviceExecuteAllowed -> evaluateCapability('device_execute', { commandType }).
    state.trustState = 'probation';
    expect(await evaluateCapability('device_execute', { partnerId: 'p1', commandType: 'notify_user' }))
      .toMatchObject({ allow: false, code: 'TRUST_PROBATION', capability: 'device_execute', reason: 'probation_default_deny' });
    expect(await evaluateCapability('device_execute', { partnerId: 'p1', commandType: 'script_cancel' }))
      .toEqual({ allow: true });
  });

  it('gates chat_open/chat_message for a probation partner but lets lifecycle chat_close through (#8743)', async () => {
    state.trustState = 'probation';
    for (const commandType of ['chat_open', 'chat_message']) {
      expect(await evaluateCapability('device_execute', { partnerId: 'p1', commandType }))
        .toMatchObject({ allow: false, code: 'TRUST_PROBATION', capability: 'device_execute' });
    }
    expect(isLifecycleCommand('chat_close')).toBe(true);
    expect(await evaluateCapability('device_execute', { partnerId: 'p1', commandType: 'chat_close' }))
      .toEqual({ allow: true });
  });

  // #14130: verify_packages can settle a saved snapshot, and settling can run a
  // restore install as SYSTEM; repair_package installs. Both are classified
  // with install_patches, never as read-only lifecycle commands.
  it.each(['probation', 'restricted'] as const)(
    'a %s partner denied install_patches is also denied verify_packages and repair_package (#14130)',
    async (trustState) => {
      state.trustState = trustState;
      const install = await evaluateCapability('device_execute', { partnerId: 'p1', commandType: 'install_patches' });
      expect(install.allow).toBe(false);
      for (const commandType of ['verify_packages', 'repair_package']) {
        expect(isLifecycleCommand(commandType)).toBe(false);
        const d = await evaluateCapability('device_execute', { partnerId: 'p1', commandType });
        expect(d).toMatchObject({ allow: false, capability: 'device_execute' });
        expect(d.allow === false && d.code).toBe(install.allow === false && install.code);
      }
    },
  );

  it('allows install_patches, verify_packages and repair_package for a trusted partner (#14130)', async () => {
    state.trustState = 'trusted';
    for (const commandType of ['install_patches', 'verify_packages', 'repair_package']) {
      expect(await evaluateCapability('device_execute', { partnerId: 'p1', commandType })).toEqual({ allow: true });
    }
  });

  it('denies PAM reconciliation reset for a restricted partner', async () => {
    state.trustState = 'restricted';
    expect(isLifecycleCommand('pam_reconcile_v2')).toBe(false);
    const decision = await evaluateCapability('device_execute', {
      partnerId: 'p1', deviceId: 'device-1', commandType: 'pam_reconcile_v2',
    });
    expect(decision).toMatchObject({ allow: false, code: 'TRUST_RESTRICTED', capability: 'device_execute' });
  });

  it('denies custom_sending_domain for a restricted partner with reason "restricted"', async () => {
    state.trustState = 'restricted';
    const d = await evaluateCapability('custom_sending_domain', { partnerId: 'p1' });
    expect(d).toMatchObject({ allow: false, code: 'TRUST_RESTRICTED', reason: 'restricted' });
  });

  it('allows custom_sending_domain for a trusted partner and writes no audit row', async () => {
    state.trustState = 'trusted';
    expect(await evaluateCapability('custom_sending_domain', { partnerId: 'p1' })).toEqual({ allow: true });
    expect(audit).not.toHaveBeenCalled();
  });

  it('allows custom_sending_domain in off mode without reading the partner row — the self-hosted path', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    state.trustState = 'probation';
    expect(await evaluateCapability('custom_sending_domain', { partnerId: 'p1' })).toEqual({ allow: true });
    expect(audit).not.toHaveBeenCalled();
  });

  it('starts a lazy promotion attempt after auditing a probation denial', async () => {
    await evaluateCapability('remote_control', { partnerId: 'p1' });

    expect(tryAutoPromote).toHaveBeenCalledWith('p1');
    expect(audit.mock.invocationCallOrder[0]).toBeLessThan(tryAutoPromote.mock.invocationCallOrder[0]!);
  });

  it('denies with TRUST_RESTRICTED when restricted', async () => {
    state.trustState = 'restricted';
    expect(await evaluateCapability('remote_control', { partnerId: 'p1' }))
      .toMatchObject({ allow: false, code: 'TRUST_RESTRICTED' });
    expect(tryAutoPromote).not.toHaveBeenCalled();
  });

  it('denies an unresolved partner in enforce mode and audits the denial', async () => {
    vi.mocked(readTrust).mockResolvedValueOnce(null);

    expect(await evaluateCapability('remote_control', { partnerId: 'missing-partner' })).toEqual({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'partner_unresolved',
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'missing-partner',
      result: 'denied',
      details: expect.objectContaining({
        code: 'TRUST_RESTRICTED',
        reason: 'partner_unresolved',
      }),
    }));
  });

  it('allows everything when trusted and writes no audit row', async () => {
    state.trustState = 'trusted';
    expect(await evaluateCapability('remote_control', { partnerId: 'p1' })).toEqual({ allow: true });
    expect(audit).not.toHaveBeenCalled();
  });

  it('allows enroll under the cap and denies at the cap', async () => {
    state.probationEnrollments = 4;
    expect(await evaluateCapability('agent_enroll', { partnerId: 'p1' })).toEqual({ allow: true });
    state.probationEnrollments = 5;
    expect(await evaluateCapability('agent_enroll', { partnerId: 'p1' }))
      .toMatchObject({ allow: false, reason: 'probation_enrollment_cap' });
  });

  it('uses the row-locked enrollment count from detail when supplied', async () => {
    state.probationEnrollments = 4;
    expect(await evaluateCapability('agent_enroll', {
      partnerId: 'p1',
      detail: { probationEnrollments: 5 },
    })).toMatchObject({ allow: false, reason: 'probation_enrollment_cap' });
  });

  it('writes only fixed, typed detail fields to denial audits', async () => {
    await evaluateCapability('remote_control', {
      partnerId: 'p1',
      deviceId: 'device-1',
      commandType: 'script',
      detail: {
        mode: 'forged',
        capability: 'forged',
        probationEnrollments: 5,
        stage: 'dispatch',
        via: 'api',
        route: 'GET /enrollment-keys/:id/installer/:platform',
        untrustedExtra: 'must-not-leak',
      },
    });

    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      details: {
        mode: 'enforce',
        capability: 'remote_control',
        code: 'TRUST_PROBATION',
        reason: 'probation_default_deny',
        deviceId: 'device-1',
        commandType: 'script',
        probationEnrollments: 5,
        stage: 'dispatch',
        via: 'api',
        route: 'GET /enrollment-keys/:id/installer/:platform',
      },
    }));
  });

  it('lets lifecycle commands through device_execute even in probation', async () => {
    expect(await evaluateCapability('device_execute', {
      partnerId: 'p1',
      commandType: 'self_uninstall',
    })).toEqual({ allow: true });
  });

  it('shadow mode allows but records the would-deny', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('shadow');
    const d = await evaluateCapability('remote_control', { partnerId: 'p1' });
    expect(d).toMatchObject({ allow: true, shadowDenied: { code: 'TRUST_PROBATION' } });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'partner.trust.capability_denied',
      details: expect.objectContaining({ mode: 'shadow' }),
    }));
  });

  it('shadow mode allows an unresolved partner and records the would-deny', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('shadow');
    vi.mocked(readTrust).mockResolvedValueOnce(null);

    expect(await evaluateCapability('remote_control', { partnerId: 'missing-partner' })).toEqual({
      allow: true,
      shadowDenied: { code: 'TRUST_RESTRICTED', reason: 'partner_unresolved' },
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      result: 'success',
      details: expect.objectContaining({
        mode: 'shadow',
        reason: 'partner_unresolved',
      }),
    }));
  });

  it('off mode allows and touches nothing', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    expect(await evaluateCapability('remote_control', { partnerId: 'p1' })).toEqual({ allow: true });
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('evaluateCapabilityContinuation', () => {
  it('denies repeated probation ticks without audit or auto-promotion side effects', async () => {
    await expect(evaluateCapabilityContinuation('remote_control', { partnerId: 'p1' }))
      .resolves.toMatchObject({ allow: false, code: 'TRUST_PROBATION' });
    await expect(evaluateCapabilityContinuation('remote_control', { partnerId: 'p1' }))
      .resolves.toMatchObject({ allow: false, code: 'TRUST_PROBATION' });

    expect(audit).not.toHaveBeenCalled();
    expect(tryAutoPromote).not.toHaveBeenCalled();
  });

  it('returns the shadow decision repeatedly without audit or promotion', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('shadow');
    await expect(evaluateCapabilityContinuation('remote_control', { partnerId: 'p1' }))
      .resolves.toMatchObject({ allow: true, shadowDenied: { code: 'TRUST_PROBATION' } });
    await expect(evaluateCapabilityContinuation('remote_control', { partnerId: 'p1' }))
      .resolves.toMatchObject({ allow: true, shadowDenied: { code: 'TRUST_PROBATION' } });

    expect(audit).not.toHaveBeenCalled();
    expect(tryAutoPromote).not.toHaveBeenCalled();
  });

});

describe('unresolvedPartnerDecision', () => {
  it('denies with TRUST_RESTRICTED under enforce and audits with no resourceId', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('enforce');

    expect(await unresolvedPartnerDecision('remote_control')).toEqual({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'partner_unresolved',
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'partner.trust.capability_denied',
      resourceType: 'partner',
      result: 'denied',
      details: expect.objectContaining({
        mode: 'enforce',
        capability: 'remote_control',
        code: 'TRUST_RESTRICTED',
        reason: 'partner_unresolved',
      }),
    }));
    const [firstCallArgs] = audit.mock.calls as unknown[][];
    expect(firstCallArgs?.[0]).not.toHaveProperty('resourceId');
  });

  it('allows under shadow but records the would-deny', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('shadow');

    expect(await unresolvedPartnerDecision('agent_enroll')).toEqual({
      allow: true,
      shadowDenied: { code: 'TRUST_RESTRICTED', reason: 'partner_unresolved' },
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      result: 'success',
      details: expect.objectContaining({ mode: 'shadow', capability: 'agent_enroll' }),
    }));
  });

  it('allows and audits nothing when trust mode is off', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');

    expect(await unresolvedPartnerDecision('device_execute')).toEqual({ allow: true });
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('command allowlist', () => {
  const apiCommandTypes = dispatchedCommandTypeLiterals();
  const agentDispatcher = agentDispatcherCommandTypes();
  const realCommandTypes = [...new Set([...apiCommandTypes, ...agentDispatcher.commandTypes])].sort();

  it('classifies every known command type exactly once', () => {
    expect(
      agentDispatcher.commandTypes.length,
      `expected command types parsed from Go dispatcher files: ${agentDispatcher.files.join(', ')}`,
    ).toBeGreaterThan(0);
    expect(
      agentDispatcher.unresolvedConstants,
      'every Go dispatcher Cmd constant must resolve to a string value',
    ).toEqual([]);
    const lifecycle = new Set<string>(LIFECYCLE_COMMAND_TYPES);
    const gated = new Set<string>(GATED_COMMAND_TYPES);
    expect(LIFECYCLE_COMMAND_TYPES.filter((type) => gated.has(type))).toEqual([]);
    for (const type of realCommandTypes) {
      expect(
        Number(lifecycle.has(type)) + Number(gated.has(type)),
        `expected ${type} in exactly one command classification`,
      ).toBe(1);
      expect(isLifecycleCommand(type)).toBe(lifecycle.has(type));
    }
  });

  it('keeps operator-directed commands gated and narrow lifecycle commands allowed', () => {
    for (const type of [
      'script',
      'network_ping',
      'network_tcp_check',
      'network_http_check',
      'network_dns_check',
      'pam_apply_v2',
      'pam_reconcile_v2',
      'apply_browser_policy',
      'dev_update',
      'snmp_poll',
      'peripheral_policy_sync',
      'peripheral_policy_sync_v2',
      'filesystem_analysis',
      'force_reboot',
      'install_patches',
      'verify_packages',
      'repair_package',
    ]) expect(isLifecycleCommand(type)).toBe(false);
    for (const type of [
      'self_uninstall',
      'terminal_stop',
      'wake_on_lan',
      'pam_cleanup_v2',
    ]) expect(isLifecycleCommand(type)).toBe(true);
  });

  it('an unknown command type is gated (fail closed)', () => {
    expect(isLifecycleCommand('brand_new_command')).toBe(false);
  });
});

/** A device transaction double: the locked partner read and the counter write. */
function enrollTx(row: { trustState: 'probation' | 'trusted' | 'restricted'; probationEnrollments: number } | null) {
  const forUpdate = vi.fn(async () => (row ? [row] : []));
  const updateWhere = vi.fn(async () => undefined);
  const updateSet = vi.fn(() => ({ where: updateWhere }));
  const tx = {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ for: forUpdate }) }) })),
    update: vi.fn(() => ({ set: updateSet })),
  };
  return { tx, forUpdate, updateSet, updateWhere };
}

describe('admitAgentEnrollTrust (device admission for enrollment and console provisioning)', () => {
  it('refuses a restricted partner and spends no probation enrollment', async () => {
    const { tx, forUpdate } = enrollTx({ trustState: 'restricted', probationEnrollments: 0 });
    const d = await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1', userId: 'u1' });
    expect(d).toMatchObject({ allow: false, code: 'TRUST_RESTRICTED', capability: 'agent_enroll', reason: 'restricted' });
    expect(forUpdate).toHaveBeenCalledWith('update');
    expect(tx.update).not.toHaveBeenCalled();
    expect(auditAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'partner.trust.capability_denied',
      resourceId: 'p1',
      details: expect.objectContaining({ capability: 'agent_enroll', reason: 'restricted' }),
    }));
  });

  it('admits a probation partner under the cap and counts the enrollment in the same transaction', async () => {
    const { tx, updateSet } = enrollTx({ trustState: 'probation', probationEnrollments: 4 });
    const d = await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1' });
    expect(d).toEqual({ allow: true });
    expect(tx.update).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ probationEnrollments: expect.anything() }));
  });

  it('refuses a probation partner at the cap using the row-locked count', async () => {
    state.probationEnrollments = 0; // the unlocked read must not decide
    const { tx } = enrollTx({ trustState: 'probation', probationEnrollments: 5 });
    const d = await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1' });
    expect(d).toMatchObject({ allow: false, code: 'TRUST_PROBATION', reason: 'probation_enrollment_cap' });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('records the row-locked probation count and the lane on the denial audit, as enrollment does', async () => {
    state.probationEnrollments = 0; // the unlocked read must not be what is recorded
    const { tx } = enrollTx({ trustState: 'probation', probationEnrollments: 5 });
    await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1', via: 'console_provision' });
    expect(auditAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'partner.trust.capability_denied',
      details: expect.objectContaining({ probationEnrollments: 5, via: 'console_provision' }),
    }));
  });

  it('writes the denial audit only after the device transaction holding the partner lock has settled', async () => {
    afterExit.state.hold = true;
    try {
      const { tx } = enrollTx({ trustState: 'restricted', probationEnrollments: 0 });
      const d = await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1', via: 'console_provision' });
      expect(d).toMatchObject({ allow: false, code: 'TRUST_RESTRICTED', reason: 'restricted' });
      // Nothing written on a second connection while the locked transaction is open.
      expect(audit).not.toHaveBeenCalled();
      expect(auditAsync).not.toHaveBeenCalled();
      expect(afterExit.deferred.map((x) => x.label)).toEqual(['partnerTrust.capabilityDenial']);
      await afterExit.deferred[0]!.work();
      // Written through the retrying writer: the deferred hook only logs a
      // failure, so a throwing write would lose the row.
      expect(audit).not.toHaveBeenCalled();
      expect(auditAsync).toHaveBeenCalledWith(expect.objectContaining({
        action: 'partner.trust.capability_denied',
        result: 'denied',
        details: expect.objectContaining({ capability: 'agent_enroll', reason: 'restricted', via: 'console_provision' }),
      }));
    } finally {
      afterExit.state.hold = false;
      afterExit.deferred.length = 0;
    }
  });

  it('a failed denial audit write does not fail a shadow-mode admission', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('shadow');
    afterExit.state.hold = true;
    audit.mockRejectedValueOnce(new Error('audit insert failed'));
    try {
      const { tx } = enrollTx({ trustState: 'restricted', probationEnrollments: 0 });
      const d = await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1' });
      expect(d).toMatchObject({ allow: true, shadowDenied: { code: 'TRUST_RESTRICTED', reason: 'restricted' } });
      expect(tx.update).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      afterExit.state.hold = false;
      afterExit.deferred.length = 0;
      audit.mockReset();
      audit.mockImplementation(async () => {});
    }
  });

  it('admits a trusted partner without counting or auditing', async () => {
    const { tx } = enrollTx({ trustState: 'trusted', probationEnrollments: 0 });
    expect(await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1' })).toEqual({ allow: true });
    expect(tx.update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a partner row that cannot be found under enforce', async () => {
    const { tx } = enrollTx(null);
    expect(await admitAgentEnrollTrust(tx as never, { partnerId: 'gone', orgId: 'o1' }))
      .toMatchObject({ allow: false, code: 'TRUST_RESTRICTED', reason: 'partner_unresolved' });
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('reads nothing and admits in off mode', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    const { tx } = enrollTx({ trustState: 'restricted', probationEnrollments: 0 });
    expect(await admitAgentEnrollTrust(tx as never, { partnerId: 'p1', orgId: 'o1' })).toEqual({ allow: true });
    expect(tx.select).not.toHaveBeenCalled();
    vi.mocked(partnerTrustMode).mockReturnValue('enforce');
  });
});

describe('requireCapability', () => {
  beforeEach(() => {
    vi.mocked(partnerForOrg).mockClear();
  });

  function appWith(auth: Record<string, unknown> | undefined) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (auth) c.set('auth' as never, auth as never);
      return next();
    });
    app.post('/x', requireCapability('installer_distribute'), (c) => c.json({ ok: true }));
    return app;
  }

  it('refuses an organization session with no partner whose org resolves to no partner', async () => {
    vi.mocked(partnerForOrg).mockResolvedValueOnce(null);
    const res = await appWith({ scope: 'organization', partnerId: null, orgId: 'o1', user: { id: 'u1' } })
      .request('/x', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'TRUST_RESTRICTED', reason: 'partner_unresolved' });
  });

  it("gates an organization session with no partner claim on its org's partner", async () => {
    state.trustState = 'restricted';
    const res = await appWith({ scope: 'organization', partnerId: null, orgId: 'o1', user: { id: 'u1' } })
      .request('/x', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(partnerForOrg).toHaveBeenCalledWith('o1');
    expect(await res.json()).toMatchObject({ error: 'TRUST_RESTRICTED', capability: 'installer_distribute' });
  });

  it("admits an organization session with no partner claim when its org's partner is trusted", async () => {
    state.trustState = 'trusted';
    const res = await appWith({ scope: 'organization', partnerId: null, orgId: 'o1', user: { id: 'u1' } })
      .request('/x', { method: 'POST' });
    expect(res.status).toBe(200);
  });

  it('refuses a partner-scope session that carries no partner', async () => {
    const res = await appWith({ scope: 'partner', partnerId: null, orgId: null, user: { id: 'u1' } })
      .request('/x', { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('admits a system session, which has no partner by design', async () => {
    const res = await appWith({ scope: 'system', partnerId: null, orgId: null, user: { id: 'u1' } })
      .request('/x', { method: 'POST' });
    expect(res.status).toBe(200);
  });

  it('gates a partner session on its own partner (unchanged)', async () => {
    state.trustState = 'restricted';
    const res = await appWith({ scope: 'partner', partnerId: 'p1', orgId: null, user: { id: 'u1' } })
      .request('/x', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(partnerForOrg).not.toHaveBeenCalled();
  });
});
