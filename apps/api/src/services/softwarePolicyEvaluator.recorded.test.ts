/**
 * What the evaluator finds for a policy without `approved` and `denied`,
 * recorded from the code before wave A4 of the plan
 * vuln-patch/2026-12-27-approve-and-deny-side-by-side. A finding may gain
 * facts (its list, the vendor, the catalog item), but which findings there are,
 * their order, their severity and the rule they name stay as they were.
 */
import { describe, expect, it } from 'vitest';
import type { SoftwarePolicyViolation } from '../db/schema';
import { evaluateSoftwareInventory, normalizeSoftwarePolicyRules, type SoftwareInventoryRow } from './softwarePolicyService';

const [CAT_A, CAT_B] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

const INVENTORY: SoftwareInventoryRow[] = [
  { name: 'Example Reader', version: '1.0', vendor: 'Example', catalogId: CAT_A },
  { name: 'Example Reader', version: '3.0', vendor: 'Other Maker', catalogId: null },
  { name: 'Example Toolbar', version: null, vendor: null, catalogId: null },
  { name: 'Notes * Pro', version: '2.5', vendor: 'Example', catalogId: CAT_B },
  { name: 'Unnamed Thing', version: '9', vendor: 'Nobody', catalogId: null },
];

const LISTS: Record<string, unknown> = {
  empty: { software: [] },
  names: { software: [{ name: 'Example Reader' }, { name: 'Absent', reason: 'why' }] },
  open: { software: [{ name: 'Example Reader' }, { name: 'Absent' }], allowUnknown: true },
  wildcards: { software: [{ name: 'example*', reason: 'first' }, { name: 'Example Reader', reason: 'second' }] },
  vendor: { software: [{ name: 'Example Reader', vendor: 'Other Maker' }, { name: 'Unnamed Thing', vendor: 'Somebody' }] },
  versions: { software: [{ name: 'Example Reader', minVersion: '2.0' }, { name: 'Example Reader', maxVersion: '0.9' }, { name: 'Example Toolbar', minVersion: '1' }] },
  catalog: { software: [{ name: 'Example Reader', catalogId: CAT_B }, { name: 'Notes*', catalogId: CAT_B }, { name: 'Gone', catalogId: CAT_A }] },
  permitted: { software: [{ name: 'Example Reader', permittedOnly: true }, { name: 'Absent', permittedOnly: true }, { name: 'Unnamed Thing' }] },
  literal: { software: [{ name: 'Notes * Pro', literalName: true }, { name: 'Example * Reader', literalName: true }] },
  armed: { software: [{ name: 'Example Toolbar', autoRemove: true, since: '2027-01-01T00:00:00.000Z' }, { name: 'Unnamed*' }] },
};

const text = (v: SoftwarePolicyViolation) => [
  v.type,
  v.severity,
  v.software ? `${v.software.name}@${v.software.version}/${v.software.vendor}` : '-',
  v.rule ? [v.rule.name, v.rule.minVersion ?? '', v.rule.maxVersion ?? '', v.rule.reason ?? ''].join('|') : '-',
].join(' ; ');

describe('findings of a policy without approved and denied', () => {
  it.each(Object.keys(LISTS).flatMap((list) => (['allowlist', 'blocklist', 'audit'] as const).map((mode) => [mode, list] as const)))(
    '%s, %s',
    (mode, list) => {
      const findings = evaluateSoftwareInventory(mode, normalizeSoftwarePolicyRules(LISTS[list]), INVENTORY);
      expect(findings.map(text)).toMatchSnapshot();
    },
  );
});
