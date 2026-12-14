import { describe, expect, it } from 'vitest';
import { comparePolicies, type PolicyRow } from './policyPredicateCompare';

const base: PolicyRow = {
  oid: 101,
  name: 'p_tenant',
  cmd: '*',
  permissive: true,
  roles: '{0}',
  qual: 'public.breeze_has_org_access(org_id)',
  with_check: 'public.breeze_has_org_access(org_id)',
};
const other: PolicyRow = { ...base, oid: 102, name: 'p_other', with_check: null };

const diff = (after: PolicyRow[], before: PolicyRow[] = [base, other]) => comparePolicies('public.t', before, after);
const entry = (policy: string, detail: RegExp) =>
  expect.objectContaining({ table: 'public.t', policy, stage: 'compare', sqlstate: null, detail: expect.stringMatching(detail) });

describe('comparePolicies', () => {
  it('reports nothing when every policy is unchanged', () => {
    expect(diff([{ ...other }, { ...base }])).toEqual([]);
  });

  it('reports one entry per changed field', () => {
    const cases: Array<[PolicyRow, RegExp]> = [
      [{ ...base, qual: 'public.breeze_has_org_access(site_id)' }, /^USING changed/],
      [{ ...base, with_check: 'true' }, /^WITH CHECK changed/],
      [{ ...base, with_check: null }, /^WITH CHECK changed .* to null$/],
      [{ ...base, qual: null }, /^USING changed .* to null$/],
      [{ ...base, cmd: 'r' }, /^command changed from \* to r$/],
      [{ ...base, roles: '{16384}' }, /^roles changed from \{0\} to \{16384\}$/],
      [{ ...base, permissive: false }, /^kind changed from permissive to restrictive$/],
      [{ ...base, name: 'p_renamed' }, /^name changed to "p_renamed"$/],
    ];
    for (const [changed, detail] of cases) {
      expect(diff([changed, other]), detail.source).toEqual([entry('p_tenant', detail)]);
    }
  });

  it('reports a slot that a policy gained', () => {
    expect(diff([base, { ...other, with_check: 'true' }])).toEqual([entry('p_other', /^WITH CHECK changed from null to "true"$/)]);
  });

  it('reports a policy that is gone and one that appeared', () => {
    expect(diff([base])).toEqual([entry('p_other', /^policy is gone after the round trip$/)]);
    expect(diff([base, other, { ...base, oid: 103, name: 'p_new' }])).toEqual([
      entry('p_new', /^policy appeared during the round trip$/),
    ]);
  });
});
