import { describe, expect, it } from 'vitest';
import {
  ownerOf, prefillFor, scheduleBlock, systemCheck,
  type ScheduleRights, type ScheduleScript, type ScheduleTarget,
} from './scheduleRules';

const ALL: ScheduleRights = { mayWrite: true, managesPartnerWide: true, mayChooseIdentity: true };
const script: ScheduleScript = { id: 's1', name: 'Clean temp files', orgId: null, runAs: 'system' };

const devices = (...rows: Array<{ orgId?: string; siteId?: string | null; name?: string }>): ScheduleTarget => ({
  type: 'devices',
  devices: rows.map((row, i) => ({ id: `d${i + 1}`, name: `PC-${i + 1}`, ...row })),
});
const groups = (...rows: Array<{ orgId?: string | null; partnerWide?: boolean }>): ScheduleTarget => ({
  type: 'groups',
  groups: rows.map((row, i) => ({ id: `g${i + 1}`, name: `Group ${i + 1}`, partnerWide: false, ...row })),
});
const ORG_A = { orgId: 'org-a' };
const ORG_B = { orgId: 'org-b' };
const PARTNER = { orgId: null, partnerWide: true };

describe('ownerOf', () => {
  it.each<[string, ScheduleTarget, unknown]>([
    ['devices of one organization', devices(ORG_A, ORG_A), { scope: 'organization', orgId: 'org-a' }],
    ['groups of one organization', groups(ORG_A, ORG_A), { scope: 'organization', orgId: 'org-a' }],
    ['only partner-wide groups', groups(PARTNER, PARTNER), { scope: 'partner' }],
    ['devices of two organizations', devices(ORG_A, ORG_B), 'several'],
    ['groups of two organizations', groups(ORG_A, ORG_B), 'several'],
    ['a partner-wide group beside one of an organization', groups(PARTNER, ORG_A), 'several'],
    ['a partner-wide group beside one of an unread organization', groups(PARTNER, {}), 'several'],
    ['two organizations beside an unread one', devices(ORG_A, {}, ORG_B), 'several'],
  ])('%s', (_name, target, owner) => {
    expect(ownerOf(target)).toEqual(owner);
  });

  it.each<[string, ScheduleTarget]>([
    ['a device without an organization', devices({})],
    ['a device without one beside a known one', devices(ORG_A, {})],
    ['an empty organization id', devices(ORG_A, { orgId: '' })],
    ['a group without one', groups(ORG_A, { orgId: null })],
    ['a group that is marked partner-wide and has an organization', groups({ orgId: 'org-a', partnerWide: true })],
    ['no device', devices()],
    ['no group', groups()],
  ])('never takes for known: %s', (_name, target) => {
    expect(ownerOf(target)).toBe('unknown');
  });
});

describe('scheduleBlock', () => {
  it('lets devices and groups of one organization, and partner-wide groups, through', () => {
    expect(scheduleBlock(script, devices(ORG_A), ALL)).toBeNull();
    expect(scheduleBlock(script, groups(ORG_A), ALL)).toBeNull();
    expect(scheduleBlock(script, groups(PARTNER), ALL)).toBeNull();
  });

  it('does not ask for the partner-wide right for an organization', () => {
    expect(scheduleBlock({ ...script, orgId: 'org-a' }, groups(ORG_A), { ...ALL, managesPartnerWide: false })).toBeNull();
  });

  it('gives no reason while an organization is not known yet: it is read on the press', () => {
    expect(scheduleBlock(script, devices(ORG_A, {}), ALL)).toBeNull();
  });

  it('no_permission', () => {
    expect(scheduleBlock(script, devices(ORG_A), { ...ALL, mayWrite: false })).toBe('no_permission');
  });
  it('several_owners', () => {
    expect(scheduleBlock(script, devices(ORG_A, ORG_B), ALL)).toBe('several_owners');
  });
  it('partner_forbidden', () => {
    expect(scheduleBlock(script, groups(PARTNER), { ...ALL, managesPartnerWide: false })).toBe('partner_forbidden');
  });
  it('partner_script', () => {
    expect(scheduleBlock({ ...script, orgId: 'org-a' }, groups(PARTNER), ALL)).toBe('partner_script');
  });
  it('script_other_owner: a script of one organization for devices or groups of another', () => {
    const own: ScheduleScript = { ...script, orgId: 'org-a' };
    expect(scheduleBlock(own, devices(ORG_B), ALL)).toBe('script_other_owner');
    expect(scheduleBlock(own, groups(ORG_B), ALL)).toBe('script_other_owner');
    expect(scheduleBlock(own, devices(ORG_A), ALL)).toBeNull();
    expect(scheduleBlock({ ...script, orgId: null }, devices(ORG_B), ALL)).toBeNull();
    // Not known yet: asked again after the read.
    expect(scheduleBlock(own, devices({}), ALL)).toBeNull();
  });
  it('elevated, only for a person who cannot choose an identity', () => {
    const elevated: ScheduleScript = { ...script, runAs: 'elevated' };
    expect(scheduleBlock(elevated, devices(ORG_A), { ...ALL, mayChooseIdentity: false })).toBe('elevated');
    expect(scheduleBlock(elevated, devices(ORG_A), ALL)).toBeNull();
    expect(scheduleBlock(script, devices(ORG_A), { ...ALL, mayChooseIdentity: false })).toBeNull();
  });

  it('identity: another one than the saved one, only for a person who cannot choose', () => {
    const none = { ...ALL, mayChooseIdentity: false };
    expect(scheduleBlock(script, devices(ORG_A), none, 'user')).toBe('identity');
    expect(scheduleBlock({ ...script, runAs: 'user' }, groups(ORG_A), none, 'system')).toBe('identity');
    expect(scheduleBlock(script, devices(ORG_A), none, 'system')).toBeNull();
    expect(scheduleBlock({ ...script, runAs: 'user' }, devices(ORG_A), none, 'user')).toBeNull();
    expect(scheduleBlock(script, devices(ORG_A), ALL, 'user')).toBeNull();
    // Nothing chosen yet: no reason to claim.
    expect(scheduleBlock(script, devices(ORG_A), none)).toBeNull();
    // An elevated script keeps its own reason, whatever the dialog shows.
    expect(scheduleBlock({ ...script, runAs: 'elevated' }, devices(ORG_A), none, 'system')).toBe('elevated');
  });

  it('gives the first reason in the order permission, owner, partner-wide right, partner-wide script, elevated', () => {
    const worst: ScheduleScript = { ...script, orgId: 'org-a', runAs: 'elevated' };
    const none: ScheduleRights = { mayWrite: false, managesPartnerWide: false, mayChooseIdentity: false };
    expect(scheduleBlock(worst, groups(PARTNER, ORG_A), none)).toBe('no_permission');
    expect(scheduleBlock(worst, groups(PARTNER, ORG_A), { ...none, mayWrite: true })).toBe('several_owners');
    expect(scheduleBlock(worst, groups(PARTNER), { ...none, mayWrite: true })).toBe('partner_forbidden');
    expect(scheduleBlock(worst, groups(PARTNER), { ...none, mayWrite: true, managesPartnerWide: true })).toBe('partner_script');
    expect(scheduleBlock(worst, devices(ORG_B), { ...none, mayWrite: true })).toBe('script_other_owner');
    expect(scheduleBlock({ ...worst, orgId: null }, groups(PARTNER), { ...none, mayWrite: true, managesPartnerWide: true })).toBe('elevated');
  });
});

describe('systemCheck', () => {
  const rows = (...systems: Array<string | undefined>) => systems.map((os, i) => ({ id: `d${i + 1}`, name: `PC-${i + 1}`, os }));
  const all = ['windows', 'macos', 'linux'];

  it('finds the chosen devices whose system the script does not support', () => {
    const devices = rows('windows', 'macos', 'linux', 'windows');
    expect(systemCheck(['windows'], devices)).toEqual({ unsupported: [devices[1], devices[2]], unknown: 0, unnamed: false });
    expect(systemCheck(all, devices)).toEqual({ unsupported: [], unknown: 0, unnamed: false });
  });

  it('claims nothing of a device whose system is not known, and says that there is one', () => {
    const devices = rows('windows', undefined, '');
    expect(systemCheck(['windows'], devices)).toEqual({ unsupported: [], unknown: 2, unnamed: true });
    expect(systemCheck(['linux'], devices)).toEqual({ unsupported: [devices[0]], unknown: 2, unnamed: false });
    // Whatever it is, the script supports it.
    expect(systemCheck(all, devices)).toEqual({ unsupported: [], unknown: 0, unnamed: false });
  });

  it('for a target without a list of devices, goes by the systems in it', () => {
    expect(systemCheck(['windows'], undefined, ['windows', 'macos'])).toEqual({ unsupported: [], unknown: 0, unnamed: true });
    expect(systemCheck(['windows'], undefined, ['windows'])).toMatchObject({ unnamed: false });
    expect(systemCheck(['windows'], undefined)).toMatchObject({ unnamed: false });
  });
});

describe('prefillFor', () => {
  const t = (key: string, values: Record<string, unknown>) =>
    key === 'scriptSchedule:name.item' ? `${values.script} on ${values.name}` : `${values.script} on ${values.count} ${key}`;
  const owner = { scope: 'organization', orgId: 'org-a' } as const;
  const build = (change: Partial<Parameters<typeof prefillFor>[0]> = {}) =>
    prefillFor({ script, runAs: 'system', target: devices(ORG_A), ...change }, owner, { t, from: '/devices#q=x' });

  it('holds the owner, the script, the ids and names, and the page', () => {
    expect(build({ target: devices({ ...ORG_A, siteId: 'site-1' }, { ...ORG_A, siteId: 'site-2' }) })).toEqual({
      owner,
      script: { id: 's1', name: 'Clean temp files' },
      target: { type: 'devices', items: [{ id: 'd1', name: 'PC-1' }, { id: 'd2', name: 'PC-2' }] },
      flowName: 'Clean temp files on 2 scriptSchedule:name.devices',
      from: '/devices#q=x',
    });
  });

  it('holds groups as groups', () => {
    const prefill = build({ target: groups(ORG_A, ORG_A) });
    expect(prefill.target).toEqual({ type: 'groups', items: [{ id: 'g1', name: 'Group 1' }, { id: 'g2', name: 'Group 2' }] });
    expect(prefill.flowName).toBe('Clean temp files on 2 scriptSchedule:name.groups');
    expect(prefill).not.toHaveProperty('siteId');
  });

  it('names a single device or group', () => {
    expect(build().flowName).toBe('Clean temp files on PC-1');
    expect(build({ target: groups(ORG_A) }).flowName).toBe('Clean temp files on Group 1');
  });

  it('counts a single device whose name no page showed, instead of giving its id', () => {
    expect(build({ target: devices({ ...ORG_A, name: 'd1' }) }).flowName).toBe('Clean temp files on 1 scriptSchedule:name.devices');
    expect(build({ target: devices({ ...ORG_A, name: '' }) }).flowName).toBe('Clean temp files on 1 scriptSchedule:name.devices');
  });

  it('takes a device named twice once', () => {
    const twice: ScheduleTarget = { type: 'devices', devices: [{ id: 'd1', name: 'PC', orgId: 'org-a' }, { id: 'd1', name: 'PC', orgId: 'org-a' }] };
    expect(build({ target: twice }).target.items).toEqual([{ id: 'd1', name: 'PC' }]);
    expect(build({ target: twice }).flowName).toBe('Clean temp files on PC');
  });

  it('leaves the identity out when it is the saved one', () => {
    expect(build()).not.toHaveProperty('runAs');
    expect(build({ script: { ...script, runAs: 'user' }, runAs: 'user' })).not.toHaveProperty('runAs');
  });

  it('sends the chosen identity when it differs, or when the saved one is not known', () => {
    expect(build({ runAs: 'user' }).runAs).toBe('user');
    expect(build({ script: { ...script, runAs: undefined } }).runAs).toBe('system');
  });

  it('sends system for an elevated script when the person can choose', () => {
    expect(build({ script: { ...script, runAs: 'elevated' }, runAs: 'system' }).runAs).toBe('system');
  });

  it('gives the site only when all devices share it', () => {
    const at = (...sites: Array<string | null | undefined>) =>
      build({ target: devices(...sites.map((siteId) => ({ ...ORG_A, siteId }))) });
    expect(at('site-1', 'site-1').siteId).toBe('site-1');
    expect(at('site-1', 'site-2')).not.toHaveProperty('siteId');
    expect(at('site-1', undefined)).not.toHaveProperty('siteId');
    expect(at(null, null)).not.toHaveProperty('siteId');
  });

  it('cuts the name at 120 characters', () => {
    const { flowName } = build({ script: { ...script, name: 'x'.repeat(200) } });
    expect(flowName).toBe('x'.repeat(120));
  });

  it('takes the parameters as they were typed, and leaves an empty set out', () => {
    expect(build({ parameters: { days: 7, force: true, path: '' } }).parameters).toEqual({ days: 7, force: true, path: '' });
    expect(build({ parameters: {} })).not.toHaveProperty('parameters');
    // Not left out in silence: the store refuses it, and the dialog says so.
    expect(build({ parameters: { list: ['a'] } }).parameters).toEqual({ list: ['a'] });
  });
});
