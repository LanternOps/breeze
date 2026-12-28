import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tool Catalog W06 (#5221) Task A7 — every `exact` / `needs_review` document
 * the converter produces passes the REAL catalog-aware validator for the
 * owner (expressions, for-each scopes, step references, built-in inputs,
 * owned references). Only the ownership lookups are faked; a generated
 * command script's placeholder id stands for the script the switch creates.
 */

vi.mock('../../toolSources/resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../toolSources/resolver')>();
  return { ...actual, resolveTenantToolsForOwner: vi.fn(async () => []) };
});
vi.mock('../ownedReferences', () => ({
  findOwnedScriptIds: vi.fn(),
  findOwnedDeviceGroupIds: vi.fn(),
  findOwnedDeviceIds: vi.fn(),
  findOwnedNotificationChannel: vi.fn(),
  findOwnedPartnerDeviceGroupIds: vi.fn(),
  findPartnerOrgDeviceGroupIds: vi.fn(),
  ownedPartnerGroupExecutionKinds: vi.fn(),
}));

import { validateFlowDocument } from '../../flowValidator';
import {
  findOwnedDeviceGroupIds,
  findOwnedDeviceIds,
  findOwnedNotificationChannel,
  findOwnedPartnerDeviceGroupIds,
  findOwnedScriptIds,
  findPartnerOrgDeviceGroupIds,
  ownedPartnerGroupExecutionKinds,
} from '../ownedReferences';
import { convertAutomation, generatedScriptPlaceholderId } from './convertAutomation';
import { AUTOMATION, CHANNEL, CHANNEL_PD, GROUP, ORG, PARTNER, SCRIPT, ctx, row } from './__fixtures__/automations';

// #14683: the partner's own group; an organization group of the same partner; another partner's group.
const PARTNER_GROUP = '44444444-4444-4444-8444-4444444444aa';
const ORG_GROUP_OF_PARTNER = '44444444-4444-4444-8444-4444444444bb';
const OTHER_PARTNER_GROUP = '44444444-4444-4444-8444-4444444444cc';

const OWNED_SCRIPTS = new Set([SCRIPT, generatedScriptPlaceholderId(AUTOMATION, 0), generatedScriptPlaceholderId(AUTOMATION, 1)]);

beforeEach(() => {
  vi.mocked(findOwnedScriptIds).mockImplementation(async (_o, ids) => new Set([...ids].filter((i) => OWNED_SCRIPTS.has(i))));
  vi.mocked(findOwnedDeviceGroupIds).mockImplementation(async (_o, ids) => new Set([...ids].filter((i) => i === GROUP)));
  vi.mocked(findOwnedDeviceIds).mockImplementation(async () => new Set());
  vi.mocked(findOwnedNotificationChannel).mockImplementation(async (_o, id) => (id === CHANNEL
    ? { id, type: 'email', orgId: ORG, partnerId: null, enabled: true }
    : id === CHANNEL_PD ? { id, type: 'pagerduty', orgId: ORG, partnerId: null, enabled: true } : null));
  vi.mocked(findOwnedPartnerDeviceGroupIds).mockImplementation(async (partnerId, ids) =>
    new Set(partnerId === PARTNER ? [...ids].filter((i) => i === PARTNER_GROUP) : []));
  vi.mocked(findPartnerOrgDeviceGroupIds).mockImplementation(async (partnerId, ids) =>
    new Set(partnerId === PARTNER ? [...ids].filter((i) => i === ORG_GROUP_OF_PARTNER || i === GROUP) : []));
  vi.mocked(ownedPartnerGroupExecutionKinds).mockImplementation(async (ids) => new Map(ids.map((i) => [i.toLowerCase(), 'members' as const])));
});

const script = { type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' };
const notify = { type: 'send_notification', notificationChannelId: CHANNEL };
const alert = { type: 'create_alert', alertSeverity: 'high', alertMessage: 'Disk low on {{device}}' };

const CASES: Array<[string, ReturnType<typeof row>]> = [
  ['schedule + script on a group', row()],
  ['event + script on the triggering device', row({ conditions: null, trigger: { type: 'event', eventType: 'alert.triggered', filter: { severity: 'critical' } } })],
  ['script then notice under stop', row({ actions: [script, notify], onFailure: 'stop', conditions: [] })],
  ['script, script under continue', row({ actions: [script, script], onFailure: 'continue' })],
  ['notify onFailure with two channels', row({ actions: [script, alert], onFailure: 'notify', notificationTargets: { channelIds: [CHANNEL, CHANNEL_PD] } })],
  ['notice first, legacy conditions', row({ actions: [notify, script], conditions: [{ type: 'tag', value: 'prod' }, { type: 'os', operator: 'is_not', value: 'macos' }] })],
  ['webhook + alert', row({ trigger: { type: 'webhook', secret: 's' }, actions: [alert] })],
  ['manual + generated command', row({ trigger: { type: 'manual' }, actions: [{ type: 'execute_command', command: 'Get-Date', shell: 'powershell' }, notify] })],
];

describe('converted documents validate for the owner', () => {
  for (const [label, r0] of CASES) {
    it(`every exact or needs_review document validates for the owner — ${label}`, async () => {
      const eventBound = (r0.trigger as { type: string }).type === 'event';
      const r = convertAutomation(r0, ctx({ currentTargets: eventBound ? null : { count: 5, osTypes: new Set(['windows']) } }));
      expect(r.fidelity, JSON.stringify(r.findings)).not.toBe('unconvertible');
      const v = await validateFlowDocument(r.document, { owner: { orgId: ORG, partnerId: PARTNER } });
      const errors = v.issues.filter((i) => i.severity === 'error');
      expect(errors, JSON.stringify(errors)).toEqual([]);
      expect(v.valid).toBe(true);
    });
  }
});

describe('a partner-wide Job on a device group (#14683)', () => {
  const PARTNER_OWNER = { orgId: null, partnerId: PARTNER };
  const pwJob = (groupId: string) => row({ orgId: null, partnerId: PARTNER, conditions: { type: 'groups', groupIds: [groupId] } });
  // The converter does not judge group ownership: every case yields a document, and the validator decides.
  const convert = (groupId: string) => {
    const r = convertAutomation(pwJob(groupId), ctx({ owner: PARTNER_OWNER, partnerOrgs: { live: 2, total: 2 } }));
    expect(r.fidelity, JSON.stringify(r.findings)).toBe('needs_review');
    return r;
  };

  it('converts, and the document validates for the partner when the group is the partner\'s own', async () => {
    const r = convert(PARTNER_GROUP);
    expect(r.document!.steps[0]!.input.target).toEqual({ type: 'groups', groupIds: [PARTNER_GROUP] });
    const v = await validateFlowDocument(r.document, { owner: PARTNER_OWNER });
    expect(v.issues.filter((i) => i.severity === 'error'), JSON.stringify(v.issues)).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it('another partner\'s group (or a missing id) does not validate: reference_not_owned', async () => {
    const r = convert(OTHER_PARTNER_GROUP);
    const v = await validateFlowDocument(r.document, { owner: PARTNER_OWNER });
    expect(v.valid).toBe(false);
    expect(v.issues.filter((i) => i.severity === 'error').map((i) => [i.code, i.pointer]))
      .toEqual([['reference_not_owned', '/steps/0/input/target/groupIds/0']]);
  });

  it('the partner\'s own group beside another partner\'s group: only the foreign id is refused', async () => {
    const r = convertAutomation(
      row({ orgId: null, partnerId: PARTNER, conditions: { type: 'groups', groupIds: [PARTNER_GROUP, OTHER_PARTNER_GROUP] } }),
      ctx({ owner: PARTNER_OWNER, partnerOrgs: { live: 2, total: 2 } }),
    );
    expect(r.document!.steps[0]!.input.target).toEqual({ type: 'groups', groupIds: [PARTNER_GROUP, OTHER_PARTNER_GROUP] });
    const v = await validateFlowDocument(r.document, { owner: PARTNER_OWNER });
    expect(v.valid).toBe(false);
    expect(v.issues.filter((i) => i.severity === 'error').map((i) => [i.code, i.pointer]))
      .toEqual([['reference_not_owned', '/steps/0/input/target/groupIds/1']]);
  });

  it('one organization\'s group does not validate: group_in_partner_flow', async () => {
    for (const groupId of [ORG_GROUP_OF_PARTNER, GROUP]) {
      const r = convert(groupId);
      const v = await validateFlowDocument(r.document, { owner: PARTNER_OWNER });
      expect(v.valid, groupId).toBe(false);
      expect(v.issues.filter((i) => i.severity === 'error').map((i) => [i.code, i.pointer]), groupId)
        .toEqual([['group_in_partner_flow', '/steps/0/input/target/groupIds/0']]);
    }
  });
});
