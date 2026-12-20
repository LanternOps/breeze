import { describe, expect, it } from 'vitest';
import { groupReference } from '../../devices/deviceGroupMenuData';
import { devicesListHref } from '../../devices/list/devicesHref';
import { assignmentRowSet, rowSetHref, type RowSetContext } from './assignmentRowSet';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';
const DEVICE = '55555555-5555-4555-8555-555555555555';

const ALL: RowSetContext = { scope: 'all' };
const ONE: RowSetContext = { scope: 'org', orgId: OTHER_ORG };
const row = (level: Parameters<typeof assignmentRowSet>[0]['level'], targetId: string, roleFilter: string[] | null = null, osFilter: string[] | null = null) =>
  ({ level, targetId, roleFilter, osFilter });

describe('assignmentRowSet', () => {
  it('an organization row reads in that organization, pins it, and adds no id condition', () => {
    expect(assignmentRowSet(row('organization', ORG), ORG, ONE)).toEqual({
      context: { scope: 'org', orgId: ORG },
      pinOrgId: ORG,
      filter: null,
      groupId: null,
    });
  });

  it("a site row pins the site's organization and filters siteId equals the site", () => {
    expect(assignmentRowSet(row('site', SITE), ORG, ALL)).toEqual({
      context: { scope: 'org', orgId: ORG },
      pinOrgId: ORG,
      filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: SITE }] },
      groupId: null,
    });
  });

  it("an org group row pins the group's organization and filters by groupReference", () => {
    expect(assignmentRowSet(row('device_group', GROUP), ORG, ONE)).toEqual({
      context: { scope: 'org', orgId: ORG },
      pinOrgId: ORG,
      filter: groupReference(GROUP),
      groupId: GROUP,
    });
  });

  it('a partner-wide group row uses the switcher context, pins nothing, and filters by groupReference', () => {
    for (const switcher of [ALL, ONE]) {
      expect(assignmentRowSet(row('device_group', GROUP), null, switcher)).toEqual({
        context: switcher,
        pinOrgId: null,
        filter: groupReference(GROUP),
        groupId: GROUP,
      });
    }
  });

  it('a partner row uses the switcher context with no condition', () => {
    expect(assignmentRowSet(row('partner', ''), null, ONE)).toEqual({ context: ONE, pinOrgId: null, filter: null, groupId: null });
    expect(assignmentRowSet(row('partner', ''), null, ALL)).toEqual({ context: ALL, pinOrgId: null, filter: null, groupId: null });
  });

  it('role and OS add deviceRole in and osType in; null adds none', () => {
    expect(assignmentRowSet(row('site', SITE, ['server', 'workstation'], ['windows']), ORG, ALL)?.filter).toEqual({
      operator: 'AND',
      conditions: [
        { field: 'siteId', operator: 'equals', value: SITE },
        { field: 'deviceRole', operator: 'in', value: ['server', 'workstation'] },
        { field: 'osType', operator: 'in', value: ['windows'] },
      ],
    });
    expect(assignmentRowSet(row('partner', '', null, ['linux']), null, ALL)?.filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'osType', operator: 'in', value: ['linux'] }],
    });
    // `[]` is stored as null: every device.
    expect(assignmentRowSet(row('organization', ORG, [], []), ORG, ALL)?.filter).toBeNull();
  });

  it('a device row has no set', () => {
    expect(assignmentRowSet(row('device', DEVICE), ORG, ALL)).toBeNull();
  });

  it('rowSetHref equals devicesListHref with class agent, the same filter and the pinned organization', () => {
    const site = assignmentRowSet(row('site', SITE, null, ['macos']), ORG, ALL)!;
    expect(rowSetHref(site)).toBe(devicesListHref({ orgId: ORG, cls: 'agent', filter: site.filter }));
    const partner = assignmentRowSet(row('partner', ''), null, ONE)!;
    expect(rowSetHref(partner)).toBe(devicesListHref({ orgId: null, cls: 'agent', filter: null }));
    expect(rowSetHref(partner)).not.toContain('orgId');
  });
});
