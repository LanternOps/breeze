import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = '33333333-3333-4333-8333-333333333333';
const OTHER_ORG = '88888888-8888-4888-8888-888888888888';
const DEV = '55555555-5555-4555-8555-555555555555';
const DEV2 = '99999999-9999-4999-8999-999999999999';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INDIRECT_TOOL = 'install_patches';

const h = vi.hoisted(() => ({
  device: null as Record<string, unknown> | null,
  selects: 0,
  systemDepth: 0,
  outsideCalls: 0,
  readInsideSystem: false,
  lastWhere: null as unknown,
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => {
      h.selects += 1;
      h.readInsideSystem = h.systemDepth > 0 && h.outsideCalls > 0;
      const chain: Record<string, unknown> = {
        from: vi.fn(() => chain),
        where: vi.fn((w: unknown) => {
          h.lastWhere = w;
          return chain;
        }),
        limit: vi.fn(() => chain),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve(h.device ? [h.device] : []).then(res, rej),
      };
      return chain;
    }),
  },
  runOutsideDbContext: vi.fn(<T,>(fn: () => T): T => {
    h.outsideCalls += 1;
    return fn();
  }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    h.systemDepth += 1;
    try {
      return await fn();
    } finally {
      h.systemDepth -= 1;
    }
  }),
  getCurrentDbAccessContext: vi.fn(() => null),
}));

// The full tool registry drags in every aiTools* domain module; only
// `deviceArgs` is read. The real registry's device args for the complete-target
// tools are pinned by intentApprovers.deviceTargets.contract.test.ts.
vi.mock('../aiTools', () => ({
  aiTools: new Map<string, { deviceArgs?: readonly string[] }>([
    ['execute_command', { deviceArgs: ['deviceId'] }],
    ['run_script', { deviceArgs: ['deviceIds'] }],
    ['manage_services', { deviceArgs: ['deviceId'] }],
    ['remediate_vulnerability', { deviceArgs: ['deviceId'] }],
    // Real shape (aiToolsTicketing.ts): a ticket MAY name the device it is about.
    ['manage_tickets', { deviceArgs: ['deviceId'] }],
    ['no_device_tool', {}],
    // Names devices, but is not in DEVICE_COMPLETE_TARGET_TOOLS.
    ['install_patches', { deviceArgs: ['deviceIds'] }], // INDIRECT_TOOL
  ]),
}));
vi.mock('../aiGuardrails', () => ({ requiredPermissionsForTool: vi.fn() }));

import { resolveProposalDeviceTarget } from './proposalTarget';
import { DEVICE_COMPLETE_TARGET_TOOLS } from '../actionIntents/intentApprovers';
import type { GrantCeiling } from './grantAuthority';

const ceiling = {
  grantId: 'g', revisionId: 'r', partnerId: 'p', grantorUserId: 'u', scopeOrgId: null, partnerWide: true,
  orgIds: new Set([ORG]), siteIds: null, permissionKeys: new Set(['*:*']), toolAllowlist: null,
  deniedTools: new Set<string>(), orgTerms: new Map(), status: 'active',
  assessmentAutonomy: { pinned: null, live: 'ask' },
} as unknown as GrantCeiling;

beforeEach(() => {
  h.device = { id: DEV, orgId: ORG, siteId: SITE_A, displayName: 'KIOSK-01', hostname: 'k01' };
  h.selects = 0;
  h.systemDepth = 0;
  h.outsideCalls = 0;
  h.readInsideSystem = false;
  h.lastWhere = null;
});

describe('resolveProposalDeviceTarget (wave map C5)', () => {
  it('the fixture indirect tool really is outside the complete-target set', () => {
    expect(DEVICE_COMPLETE_TARGET_TOOLS.has(INDIRECT_TOOL)).toBe(false);
    expect(DEVICE_COMPLETE_TARGET_TOOLS.has('manage_services')).toBe(true);
  });

  it('a tool without device args has no target', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'no_device_tool', args: {}, orgId: ORG, ceiling })).toEqual({ kind: 'none' });
    expect(await resolveProposalDeviceTarget({ toolName: 'not_a_tool', args: { deviceId: DEV }, orgId: ORG, ceiling })).toEqual({ kind: 'none' });
    expect(h.selects).toBe(0);
  });

  it('a device tool outside the complete-target set that names a device is indirect', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: INDIRECT_TOOL, args: { deviceIds: [DEV] }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_indirect' });
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_tickets', args: { action: 'create', deviceId: DEV }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_indirect' });
    expect(h.selects).toBe(0);
  });

  it('a tool outside the complete-target set that names no device has no device target (creation decides)', async () => {
    // A ticket proposal must reach createActionIntent, whose agent guardrails
    // refuse it as agent_policy_denied until a ticket scope exists (owner
    // default), rather than being refused here as a device target.
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_tickets', args: { action: 'close', ticketId: 't1' }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'none' });
    expect(await resolveProposalDeviceTarget({ toolName: INDIRECT_TOOL, args: { groupId: 'g' }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'none' });
    expect(h.selects).toBe(0);
  });

  it('a malformed device argument on a tool outside the complete-target set is unresolved', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_tickets', args: { deviceId: 42 }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
  });

  it('two devices, or none, is unresolved', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'run_script', args: { deviceIds: [DEV, DEV2] }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
    expect(await resolveProposalDeviceTarget({ toolName: 'run_script', args: { groupId: 'g' }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
    expect(await resolveProposalDeviceTarget({ toolName: 'run_script', args: { deviceIds: [] }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
    expect(await resolveProposalDeviceTarget({ toolName: 'remediate_vulnerability', args: {}, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
    expect(h.selects).toBe(0);
  });

  it.each([
    ['a number', { deviceId: 5 }],
    ['an object', { deviceId: { id: DEV } }],
    ['an empty string', { deviceId: '' }],
  ])('a malformed device argument (%s) is unresolved', async (_label, args) => {
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
  });

  it('an array with a non-string entry is unresolved', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'run_script', args: { deviceIds: [DEV, 7] }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_unresolved' });
  });

  it('the same device named twice is one target', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'run_script', args: { deviceIds: [DEV, DEV] }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'device', deviceId: DEV, displayName: 'KIOSK-01' });
  });

  it('a device in another org is refused', async () => {
    h.device = { id: DEV, orgId: OTHER_ORG, siteId: SITE_A, displayName: null, hostname: 'x' };
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_not_in_org' });
  });

  it('a missing device is refused as not in the org', async () => {
    h.device = null;
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_not_in_org' });
  });

  it('an id that is not a uuid names no device and is not read', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: 'KIOSK-01' }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'refused', code: 'target_not_in_org' });
    expect(h.selects).toBe(0);
  });

  it('a device outside the grant site terms for that org is refused (defence in depth; unreachable while assessment excludes site-restricted orgs)', async () => {
    h.device = { id: DEV, orgId: ORG, siteId: SITE_B, displayName: 'KIOSK-01', hostname: 'k01' };
    const restricted = { ...ceiling, orgTerms: new Map([[ORG, { permissionKeys: new Set(['*:*']), siteIds: new Set([SITE_A]) }]]) } as GrantCeiling;
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling: restricted }))
      .toEqual({ kind: 'refused', code: 'target_outside_reach' });
  });

  it('a ceiling-wide site restriction applies too, and a device with no site is outside it', async () => {
    const restricted = { ...ceiling, siteIds: new Set([SITE_A]) } as GrantCeiling;
    h.device = { id: DEV, orgId: ORG, siteId: SITE_B, displayName: 'KIOSK-01', hostname: 'k01' };
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling: restricted }))
      .toEqual({ kind: 'refused', code: 'target_outside_reach' });
    h.device = { id: DEV, orgId: ORG, siteId: null, displayName: 'KIOSK-01', hostname: 'k01' };
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling: restricted }))
      .toEqual({ kind: 'refused', code: 'target_outside_reach' });
    h.device = { id: DEV, orgId: ORG, siteId: SITE_A, displayName: 'KIOSK-01', hostname: 'k01' };
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling: restricted }))
      .toEqual({ kind: 'device', deviceId: DEV, displayName: 'KIOSK-01' });
  });

  it('one device in org and reach is the target, read under system context', async () => {
    expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'device', deviceId: DEV, displayName: 'KIOSK-01' });
    expect(h.selects).toBe(1);
    expect(h.readInsideSystem).toBe(true);
  });

  it('a device without a display name is shown by hostname', async () => {
    h.device = { id: DEV, orgId: ORG, siteId: SITE_A, displayName: null, hostname: 'k01' };
    expect(await resolveProposalDeviceTarget({ toolName: 'execute_command', args: { deviceId: DEV }, orgId: ORG, ceiling }))
      .toEqual({ kind: 'device', deviceId: DEV, displayName: 'k01' });
  });
});
