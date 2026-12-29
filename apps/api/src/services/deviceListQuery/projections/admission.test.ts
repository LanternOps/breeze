import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../db', () => ({ db: {} }));

import type { AdmissionGroup } from '../../groupAdmissions';
import { FilterValueError } from '../../filterEngine';
import { admissionProjection } from './admission';
import { compileDeviceListProjections } from './compile';

// The states themselves, and who reads them, are checked against Postgres in
// __tests__/integration/deviceListAdmissionProjection.integration.test.ts.

const dialect = new PgDialect();
const render = (part: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(part);
const GROUP = 'a0000000-0000-4000-8000-000000000001';
const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'kiosk-rule-value' }] };
const include = [{ name: 'admission', args: { groupId: GROUP } }];

const compiledFor = (group: Partial<AdmissionGroup> = {}) => compileDeviceListProjections(include, new Map([['admission', {
  groupId: GROUP,
  review: { revision: 7, group: { id: GROUP, orgId: ORG, siteId: null, name: 'g', type: 'dynamic', filterConditions: RULE, ...group } },
}]]));

describe('admission projection', () => {
  it('compiles to no state, and a filter that matches nothing, until the group is resolved or when the caller has no review list', () => {
    for (const compiled of [
      compileDeviceListProjections(include),
      compileDeviceListProjections(include, new Map([['admission', { groupId: GROUP, review: null }]])),
    ]) {
      const join = render(compiled.joins[0]!);
      expect(join.params).toEqual([]);
      expect(join.sql).not.toContain('device_group');
      expect(render(compiled.filterFields.get('admission.state')!('equals', 'proposed'))).toMatchObject({ sql: 'FALSE', params: [] });
      expect(compiled.review).toMatchObject({ groupId: null, revision: null });
      expect(render(compiled.review!.state).sql).toBe('NULL::text');
    }
    expect(compileDeviceListProjections(include).argResolvers.map((r) => r.name)).toEqual(['admission']);
  });

  it('takes the group only from the resolver, never a resolved group from the request', () => {
    const forged = [{ name: 'admission', args: { groupId: GROUP, review: { revision: 1, group: { id: GROUP } } } }];
    expect(() => compileDeviceListProjections(forged)).toThrow(expect.objectContaining({ status: 400, details: { path: ['include', 0, 'args'] } }));
  });

  it('a malformed state is refused before the group is read', () => {
    const state = compileDeviceListProjections(include).filterFields.get('admission.state')!;
    for (const [operator, value] of [['equals', 'waiting'], ['equals', null], ['in', []], ['in', ['proposed', 'x']], ['notEquals', 'proposed']] as const) {
      expect(() => state(operator, value), operator).toThrow(FilterValueError);
    }
  });

  it('compares the rule within the group\'s owner and site', () => {
    const org = render(compiledFor({ siteId: 'e1000000-0000-4000-8000-000000000001' }).review!.state);
    expect(org.params).toEqual(expect.arrayContaining(['kiosk-rule-value', ORG, 'e1000000-0000-4000-8000-000000000001']));
    const partner = render(compiledFor({ orgId: null, partnerId: PARTNER, siteId: null } as Partial<AdmissionGroup>).review!.state);
    expect(partner.sql).toContain('o.partner_id');
    expect(partner.params).toContain(PARTNER);
  });

  it('a rule that cannot be read matches nothing, and says so in the log', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(render(compiledFor({ filterConditions: { operator: 'XOR' } }).review!.state).sql).toContain('ELSE FALSE');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be read'), { groupId: GROUP });
    warn.mockRestore();
  });

  it('names the group and the revision its states are for', () => {
    expect(compiledFor().review).toMatchObject({ field: 'admission.state', groupId: GROUP, revision: 7 });
    expect(admissionProjection.filterFields!['admission.state']!.deviceReported).toBe(false);
  });
});
