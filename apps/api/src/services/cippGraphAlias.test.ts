import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../db', () => {
  const chain = {
    select: vi.fn(() => chain),
    from: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    limit: vi.fn(() => Promise.resolve([])),
  };
  return { db: chain };
});

vi.mock('./cippClient', () => ({
  getCippToken: vi.fn(() => Promise.resolve('tok')),
  fetchCippList: vi.fn(() => Promise.resolve([])),
}));

import { db } from '../db';
import { fetchCippList } from './cippClient';
import { cippAliasReadForDirectTool, resolveCippOverride } from './cippGraphAlias';

const chain = db as unknown as {
  limit: ReturnType<typeof vi.fn>;
};
const mockedFetch = vi.mocked(fetchCippList);

const ORG = 'org-1';
const OVERRIDE_ROW = {
  integrationId: 'int-1',
  baseUrl: 'https://cipp.test',
  clientId: 'cid',
  clientSecretEncrypted: 'enc',
  aadTenantId: 'aad-1',
  apiScope: null,
  cippTenantId: 'cipp-tenant-1',
  tenantDomain: 'client.test',
  tenantName: 'Client',
  orgId: ORG,
};

function withOverrideRow(row: typeof OVERRIDE_ROW | null) {
  chain.limit.mockResolvedValue(row ? [row] : []);
}

beforeEach(() => {
  vi.clearAllMocks();
  withOverrideRow(OVERRIDE_ROW);
});

describe('resolveCippOverride', () => {
  it('returns the override when the integration row and mapping both exist', async () => {
    const override = await resolveCippOverride(ORG);
    expect(override).toMatchObject({ integrationId: 'int-1', cippTenantId: 'cipp-tenant-1', orgId: ORG });
  });

  it('returns null when no mapping row exists (toggle off or unmapped org)', async () => {
    withOverrideRow(null);
    expect(await resolveCippOverride(ORG)).toBeNull();
  });
});

describe('cippAliasReadForDirectTool', () => {
  it('serves get_user from CIPP ListUsers and projects the allowlisted fields', async () => {
    mockedFetch.mockResolvedValueOnce([
      { id: 'u1', userPrincipalName: 'alice@client.test', displayName: 'Alice', accountEnabled: true, secret: 'nope' },
    ] as never);

    const result = await cippAliasReadForDirectTool(ORG, 'get_user', { userId: 'u1' });

    expect(result).toEqual({ kind: 'ok', data: expect.objectContaining({ id: 'u1', userPrincipalName: 'alice@client.test' }) });
    expect(result!.kind === 'ok' && (result!.data as Record<string, unknown>).secret).toBeUndefined();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0][1]).toContain('/api/ListUsers');
  });

  it('serves list_groups from CIPP ListGroups as a collection', async () => {
    mockedFetch.mockResolvedValueOnce([
      { id: 'g1', displayName: 'Staff', mail: 'staff@client.test' },
    ] as never);

    const result = await cippAliasReadForDirectTool(ORG, 'list_groups', {});

    expect(result).toEqual({ kind: 'ok', data: [expect.objectContaining({ id: 'g1', displayName: 'Staff' })] });
    expect(mockedFetch.mock.calls[0][1]).toContain('/api/ListGroups');
  });

  it('falls through (null) for tools CIPP cannot answer', async () => {
    expect(await cippAliasReadForDirectTool(ORG, 'disable_user', { userId: 'u1' })).toBeNull();
    expect(await cippAliasReadForDirectTool(ORG, 'reset_user_password', { userId: 'u1' })).toBeNull();
    expect(chain.limit).not.toHaveBeenCalled();
  });

  it('serves get_user_signin_activity from CIPP ListSignIns', async () => {
    mockedFetch.mockResolvedValueOnce([
      { id: 'si1', userPrincipalName: 'alice@client.test', appDisplayName: 'Outlook', ipAddress: '1.2.3.4' },
    ] as never);

    const result = await cippAliasReadForDirectTool(ORG, 'get_user_signin_activity', { userId: 'alice@client.test' });

    expect(result).toEqual({ kind: 'ok', data: [expect.objectContaining({ id: 'si1', userPrincipalName: 'alice@client.test' })] });
    expect(mockedFetch.mock.calls[0][1]).toContain('/api/ListSignIns');
  });

  it('serves get_group_members from CIPP ListGroupMembers', async () => {
    mockedFetch.mockResolvedValueOnce([
      { id: 'm1', groupId: 'g1', displayName: 'Alice', userPrincipalName: 'alice@client.test' },
    ] as never);

    const result = await cippAliasReadForDirectTool(ORG, 'get_group_members', { groupId: 'g1' });

    expect(result).toEqual({ kind: 'ok', data: [expect.objectContaining({ id: 'm1', displayName: 'Alice', userPrincipalName: 'alice@client.test' })] });
    expect(mockedFetch.mock.calls[0][1]).toContain('/api/ListGroupMembers');
  });

  it('serves get_user_mailboxes from CIPP ListMailboxes', async () => {
    mockedFetch.mockResolvedValueOnce([
      { id: 'u1', userPrincipalName: 'alice@client.test', mail: 'alice@client.test', proxyAddresses: ['smtp:alice@client.test'] },
    ] as never);

    const result = await cippAliasReadForDirectTool(ORG, 'get_user_mailboxes', { userId: 'u1' });

    expect(result).toEqual({ kind: 'ok', data: expect.objectContaining({ id: 'u1', mail: 'alice@client.test' }) });
    expect(mockedFetch.mock.calls[0][1]).toContain('/api/ListMailboxes');
  });

  it('falls through for writes — the alias layer is read-only', async () => {
    expect(await cippAliasReadForDirectTool(ORG, 'disable_user', { userId: 'u1' })).toBeNull();
    expect(await cippAliasReadForDirectTool(ORG, 'reset_user_password', { userId: 'u1' })).toBeNull();
    expect(chain.limit).not.toHaveBeenCalled();
  });

  it('falls through when the toggle is off (no override row)', async () => {
    withOverrideRow(null);
    expect(await cippAliasReadForDirectTool(ORG, 'get_user', { userId: 'u1' })).toBeNull();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('maps a CIPP not-found to a not_found error', async () => {
    mockedFetch.mockResolvedValueOnce([] as never);
    expect(await cippAliasReadForDirectTool(ORG, 'get_user', { userId: 'ghost' })).toEqual({
      kind: 'error', code: 'not_found', message: 'Not found in the CIPP backend.',
    });
  });

  it('maps a CIPP transport failure to a tool_error', async () => {
    mockedFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await cippAliasReadForDirectTool(ORG, 'get_user', { userId: 'u1' })).toEqual({
      kind: 'error', code: 'tool_error', message: 'The CIPP backend did not answer.',
    });
  });

  it('returns null for get_user with no identifier rather than querying CIPP', async () => {
    expect(await cippAliasReadForDirectTool(ORG, 'get_user', {})).toBeNull();
    expect(chain.limit).not.toHaveBeenCalled();
  });
});