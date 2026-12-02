import { describe, expect, it } from 'vitest';
import {
  buildBackupCustomerSuggestions,
  restrictSuggestionsToOrgs,
  type BackupCustomerRowForMatch,
} from './customerSuggestions';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_C = '33333333-3333-4333-8333-333333333333';

const orgs = [
  { id: ORG_A, name: 'Acme Inc' },
  { id: ORG_B, name: 'Globex LLC' },
  { id: ORG_C, name: 'Globex Corp' },
];

const row = (o: Partial<BackupCustomerRowForMatch> & { id: string }): BackupCustomerRowForMatch => ({
  vendorCustomerName: 'Acme',
  vendorExternalCode: null,
  orgId: null,
  mappingSource: null,
  ...o,
});

describe('buildBackupCustomerSuggestions', () => {
  it('suggests the org whose name matches an undecided customer', () => {
    const out = buildBackupCustomerSuggestions([row({ id: 'c1', vendorCustomerName: 'ACME, Inc.' })], orgs);
    expect(out.get('c1')).toEqual({ status: 'match', orgId: ORG_A, orgName: 'Acme Inc', tier: 'normalized', matchKey: 'acme' });
  });

  it('offers no auto-selected org when two orgs match the name', () => {
    const out = buildBackupCustomerSuggestions([row({ id: 'c1', vendorCustomerName: 'Globex' })], orgs);
    const s = out.get('c1');
    expect(s?.status).toBe('ambiguous');
    expect(s).not.toHaveProperty('orgId');
  });

  it('gives no suggestion to a customer someone chose to keep unmapped', () => {
    const out = buildBackupCustomerSuggestions([row({ id: 'c1', mappingSource: 'manual_unmapped' })], orgs);
    expect(out.has('c1')).toBe(false);
  });

  it('gives no suggestion to a mapped customer and never offers its org to another', () => {
    const out = buildBackupCustomerSuggestions([
      row({ id: 'c1', vendorCustomerName: 'Acme', orgId: ORG_A, mappingSource: 'auto_external_code' }),
      row({ id: 'c2', vendorCustomerName: 'Acme Inc' }),
    ], orgs);
    expect(out.has('c1')).toBe(false);
    expect(out.has('c2')).toBe(false);
  });

  it('never suggests an org another undecided customer’s external code will claim on the next sync', () => {
    const out = buildBackupCustomerSuggestions([
      row({ id: 'c1', vendorCustomerName: 'Something Else', vendorExternalCode: ORG_A }),
      row({ id: 'c2', vendorCustomerName: 'Acme Inc' }),
    ], orgs);
    expect(out.has('c2')).toBe(false);
  });

  it('marks two customers reaching one org as contested, naming the other', () => {
    const out = buildBackupCustomerSuggestions([
      row({ id: 'c1', vendorCustomerName: 'Acme' }),
      row({ id: 'c2', vendorCustomerName: 'Acme Inc' }),
    ], orgs);
    expect(out.get('c1')).toMatchObject({
      status: 'contested',
      orgId: ORG_A,
      contestedWith: [{ customerId: 'c2', vendorCustomerName: 'Acme Inc' }],
    });
  });
});

describe('restrictSuggestionsToOrgs', () => {
  it('drops every suggestion that names an org outside the allowed set', () => {
    const suggestions = buildBackupCustomerSuggestions([
      row({ id: 'c1', vendorCustomerName: 'Acme' }),
      row({ id: 'c2', vendorCustomerName: 'Globex' }),
    ], orgs);
    // c1 -> ORG_A is refused; c2 is ambiguous over B and C, and C is refused.
    expect(restrictSuggestionsToOrgs(suggestions, (id) => id === ORG_B).size).toBe(0);
    expect([...restrictSuggestionsToOrgs(suggestions, () => true).keys()].sort()).toEqual(['c1', 'c2']);
  });
});
