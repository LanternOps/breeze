import { describe, expect, it } from 'vitest';
import {
  buildCippTenantSuggestionsFromData,
  domainRoot,
  type CippMappableOrg,
  type CippTenantMappingForMatch,
} from './cippCompanyMapping';

const orgs: CippMappableOrg[] = [
  { id: 'org-acme', name: 'Acme Manufacturing', slug: 'acme-manufacturing' },
  { id: 'org-dovetech', name: 'Dove Technologies', slug: 'dove-technologies' },
  { id: 'org-globex', name: 'Globex', slug: 'globex' },
];

function mapping(over: Partial<CippTenantMappingForMatch> & Pick<CippTenantMappingForMatch, 'cippTenantId'>): CippTenantMappingForMatch {
  return {
    cippTenantId: over.cippTenantId,
    cippTenantDomain: over.cippTenantDomain ?? null,
    cippTenantName: over.cippTenantName ?? null,
    orgId: over.orgId ?? null,
    ignored: over.ignored ?? false,
  };
}

describe('domainRoot', () => {
  it('uses the first label for *.onmicrosoft.com tenants', () => {
    expect(domainRoot('acme.onmicrosoft.com')).toBe('acme');
    expect(domainRoot('dovetech.onmicrosoft.com')).toBe('dovetech');
  });
  it('uses the label before the TLD for plain domains', () => {
    expect(domainRoot('acme.com')).toBe('acme');
    expect(domainRoot('mail.acme.com')).toBe('acme');
  });
  it('uses the label before a two-part suffix', () => {
    expect(domainRoot('acme.co.uk')).toBe('acme');
    expect(domainRoot('acme.com.au')).toBe('acme');
  });
  it('returns empty for missing domains', () => {
    expect(domainRoot(null)).toBe('');
    expect(domainRoot('')).toBe('');
  });
});

describe('buildCippTenantSuggestionsFromData', () => {
  it('suggests the org whose name matches an onmicrosoft tenant domain', () => {
    const suggestions = buildCippTenantSuggestionsFromData(
      [mapping({ cippTenantId: 'tenant-1', cippTenantDomain: 'acme.onmicrosoft.com', cippTenantName: 'Acme' })],
      orgs,
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ cippTenantId: 'tenant-1', orgId: 'org-acme', score: 5 });
  });
  it('suggests nothing for an unmapped tenant whose domain matches no org', () => {
    const suggestions = buildCippTenantSuggestionsFromData(
      [mapping({ cippTenantId: 'tenant-1', cippTenantDomain: 'unrelated.onmicrosoft.com', cippTenantName: 'Unrelated' })],
      orgs,
    );
    expect(suggestions).toHaveLength(0);
  });
  it('skips tenants already mapped or ignored', () => {
    const suggestions = buildCippTenantSuggestionsFromData(
      [
        mapping({ cippTenantId: 'tenant-1', cippTenantDomain: 'acme.onmicrosoft.com', cippTenantName: 'Acme', orgId: 'org-acme' }),
        mapping({ cippTenantId: 'tenant-2', cippTenantDomain: 'globex.onmicrosoft.com', cippTenantName: 'Globex', ignored: true }),
      ],
      orgs,
    );
    expect(suggestions).toHaveLength(0);
  });
  it('never suggests an org already claimed by another tenant', () => {
    const suggestions = buildCippTenantSuggestionsFromData(
      [
        mapping({ cippTenantId: 'tenant-1', cippTenantDomain: 'acme.onmicrosoft.com', cippTenantName: 'Acme', orgId: 'org-acme' }),
        mapping({ cippTenantId: 'tenant-2', cippTenantDomain: 'acme.onmicrosoft.com', cippTenantName: 'Acme' }),
      ],
      orgs,
    );
    expect(suggestions).toHaveLength(0);
  });
  it('ranks domain matches above name-only matches', () => {
    const suggestions = buildCippTenantSuggestionsFromData(
      [
        mapping({ cippTenantId: 'tenant-dove', cippTenantDomain: 'dovetech.onmicrosoft.com', cippTenantName: 'Dove' }),
        mapping({ cippTenantId: 'tenant-globex', cippTenantDomain: 'globex.onmicrosoft.com', cippTenantName: 'Globex' }),
      ],
      orgs,
    );
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]).toMatchObject({ cippTenantId: 'tenant-globex', score: 5 });
  });
});
