import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbMocks, cippMocks } = vi.hoisted(() => ({
  dbMocks: { select: vi.fn() },
  cippMocks: { getCippToken: vi.fn(), fetchCippList: vi.fn() },
}));

vi.mock('../../../db', () => ({
  db: { select: dbMocks.select },
}));
vi.mock('../../cippClient', () => ({
  getCippToken: cippMocks.getCippToken,
  fetchCippList: cippMocks.fetchCippList,
}));

import { cippTenantChecker } from './cippTenant';
import type { DomainCheckTarget } from '../types';

const ORG_ID = '33333333-3333-4333-8333-333333333333';
const INTEGRATION_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '55555555-5555-4555-8555-555555555555';

function target(domain = 'acme.example'): DomainCheckTarget {
  return { rowId: 'row-1', orgId: ORG_ID, partnerId: 'p-1', domain, verificationToken: null };
}

const INTEGRATION = {
  baseUrl: 'https://cipp.example',
  clientId: 'client-1',
  clientSecretEncrypted: 'enc-secret',
  tenantId: TENANT_ID,
  apiScope: 'CippApi',
};

/**
 * The checker runs two selects in order: the org's CIPP tenant mapping
 * (inner join on the integration), then the integration row itself. Queue one
 * result array per select; each chain resolves through limit().
 */
function queueSelects(...results: Array<Array<Record<string, unknown>>>) {
  const queue = [...results];
  dbMocks.select.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'innerJoin', 'where']) chain[method] = () => chain;
    chain.limit = async () => queue.shift() ?? [];
    return chain;
  });
}

function mappedTenant(domains: string[], tenantId = TENANT_ID) {
  return { tenantId, domains };
}

describe('cippTenantChecker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queueSelects(
      [{ integrationId: INTEGRATION_ID, cippTenantId: TENANT_ID }],
      [INTEGRATION],
    );
    cippMocks.getCippToken.mockResolvedValue('token-1');
  });

  it('declares the cipp method', () => {
    expect(cippTenantChecker.method).toBe('cipp');
  });

  it('fails tenant_not_proven when the org has no CIPP tenant mapping', async () => {
    queueSelects([], [INTEGRATION]);
    expect(await cippTenantChecker.check(target())).toEqual({ status: 'fail', reason: 'tenant_not_proven' });
    expect(cippMocks.fetchCippList).not.toHaveBeenCalled();
  });

  it('is unavailable when the mapped integration lacks credentials', async () => {
    queueSelects(
      [{ integrationId: INTEGRATION_ID, cippTenantId: TENANT_ID }],
      [{ ...INTEGRATION, clientSecretEncrypted: null }],
    );
    expect(await cippTenantChecker.check(target())).toEqual({ status: 'unavailable', reason: 'cipp_unavailable' });
    expect(cippMocks.getCippToken).not.toHaveBeenCalled();
  });

  it('fails tenant_not_proven when CIPP does not list the mapped tenant', async () => {
    cippMocks.fetchCippList.mockResolvedValue([mappedTenant(['other.example'], 'different-tenant')]);
    expect(await cippTenantChecker.check(target())).toEqual({ status: 'fail', reason: 'tenant_not_proven' });
  });

  it('fails not_in_directory when the domain is not among the tenants domains', async () => {
    cippMocks.fetchCippList.mockResolvedValue([mappedTenant(['other.example'])]);
    expect(await cippTenantChecker.check(target())).toEqual({ status: 'fail', reason: 'not_in_directory' });
  });

  it('passes with cipp evidence when the domain is listed, case-insensitively', async () => {
    cippMocks.fetchCippList.mockResolvedValue([mappedTenant(['ACME.Example', 'beta.example'])]);
    expect(await cippTenantChecker.check(target('acme.example'))).toEqual({
      status: 'pass',
      evidence: { via: 'cipp', tenantId: TENANT_ID, integrationId: INTEGRATION_ID },
    });
    expect(cippMocks.getCippToken).toHaveBeenCalledWith({
      base_url: INTEGRATION.baseUrl,
      client_id: INTEGRATION.clientId,
      client_secret_encrypted: INTEGRATION.clientSecretEncrypted,
      tenant_id: INTEGRATION.tenantId,
      api_scope: INTEGRATION.apiScope,
      import_filter: null,
    });
    expect(cippMocks.fetchCippList).toHaveBeenCalledWith(
      { base_url: INTEGRATION.baseUrl },
      `/api/ListTenants?tenantFilter=${encodeURIComponent(TENANT_ID)}`,
      'token-1',
    );
  });

  it('is unavailable when the CIPP transport fails', async () => {
    cippMocks.fetchCippList.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await cippTenantChecker.check(target())).toEqual({ status: 'unavailable', reason: 'cipp_unavailable' });
  });

  it('is unavailable when the token fetch fails', async () => {
    cippMocks.getCippToken.mockRejectedValue(new Error('401'));
    expect(await cippTenantChecker.check(target())).toEqual({ status: 'unavailable', reason: 'cipp_unavailable' });
  });
});