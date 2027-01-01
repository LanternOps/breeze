import { beforeEach, describe, expect, it, vi } from 'vitest';

// The CIPP sync writes an m365_connections row for every mapped org when the
// CIPP Entra App integration is on. Two credential shapes reach that write, and
// the row has to satisfy m365_connections_credential_location_check:
//
//   vault branch    -> vault_ref + credential_version, client_secret NULL,
//                      profile/credential_domain 'customer-graph-read'
//   inline branch   -> the integration's own sealed Entra secret, client_secret
//                      set, vault_ref NULL, profile/credential_domain
//                      'legacy-direct'
//
// The check only permits a non-null client_secret with a null vault_ref on the
// legacy-direct profile. Writing 'customer-graph-read' there made the insert
// fail, and because the write shared the tenant's held transaction the abort
// then killed every later statement in the job — the connection never landed
// and the sync reported the abort instead of its own error.
//
// These tests pin both halves: the profile the inline branch writes, and the
// fact that the write runs outside the held transaction.

type CapturedSql = { text: string; values: unknown[] };

const { captured, executeMock, outsideDbContextCalls } = vi.hoisted(() => ({
  captured: [] as CapturedSql[],
  executeMock: vi.fn(),
  outsideDbContextCalls: { count: 0 },
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    // Capture the rendered statement instead of letting drizzle build a Sql
    // object, so assertions read as plain text.
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const entry = { text: strings.join('?'), values };
      captured.push(entry);
      return entry;
    },
  };
});

vi.mock('../db', () => ({
  db: {
    execute: executeMock,
    // hasDirectM365Connection selects through the query builder; an empty
    // result keeps the CIPP user import alive for the test org.
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async () => []),
      })),
    })),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => {
    outsideDbContextCalls.count += 1;
    return fn();
  }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  cippIntegrations: { id: 'cippIntegrations.id' },
  cippTenantMappings: { integrationId: 'cippTenantMappings.integrationId' },
  m365Connections: { id: 'm365Connections.id', orgId: 'm365Connections.orgId', profile: 'm365Connections.profile' },
}));

const { decryptCippSecret, fetchJson, getCippToken, rowsOf, tenantFilterOf, cippUrl } = vi.hoisted(() => ({
  decryptCippSecret: vi.fn((v: string) => `decrypted:${v}`),
  fetchJson: vi.fn(),
  getCippToken: vi.fn(async () => 'token'),
  rowsOf: vi.fn((rows: unknown) => rows),
  tenantFilterOf: vi.fn(),
  cippUrl: vi.fn((_base: string, path: string) => `https://cipp.test${path}`),
}));

vi.mock('./cippClient', () => ({
  cippUrl,
  decryptCippSecret,
  fetchCippList: vi.fn(async () => []),
  fetchJson,
  getCippToken,
  matchesUserImportFilter: vi.fn(() => true),
  rowsOf,
  tenantFilterOf,
  toIso: vi.fn((v: unknown) => v),
}));

import { syncCippIntegration } from './cippSyncService';

const INTEGRATION_ID = '11111111-1111-4111-8111-111111111111';
const PARTNER_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const TENANT_ID = '44444444-4444-4444-8444-444444444444';

const integrationRow = {
  id: INTEGRATION_ID,
  partner_id: PARTNER_ID,
  base_url: 'https://cipp.test',
  client_id: 'cipp-client',
  client_secret_encrypted: 'sealed-cipp-secret',
  tenant_id: TENANT_ID,
  api_scope: 'api://cipp-client/.default',
  user_import_filter: null,
  is_active: true,
  import_contacts: false,
  auto_confirm_contacts: false,
  auto_confirm_domains: false,
  entra_client_id: 'entra-app-client',
  entra_client_secret_encrypted: 'sealed-entra-secret',
  entra_tenant_id: TENANT_ID,
  entra_enabled: true,
};

const mappingRow = {
  id: '55555555-5555-4555-8555-555555555555',
  cipp_tenant_id: TENANT_ID,
  cipp_tenant_domain: 'dove.onmicrosoft.com',
  org_id: ORG_ID,
  ignored: false,
};

function stubSync({
  vaultRef = '',
  credentialVersion = '',
  connectionWriteFails = false,
}: {
  vaultRef?: string;
  credentialVersion?: string;
  connectionWriteFails?: boolean;
} = {}) {
  if (vaultRef) process.env.M365_CUSTOMER_GRAPH_READ_VAULT_REF = vaultRef;
  else delete process.env.M365_CUSTOMER_GRAPH_READ_VAULT_REF;
  if (credentialVersion) process.env.M365_CUSTOMER_GRAPH_READ_CREDENTIAL_VERSION = credentialVersion;
  else delete process.env.M365_CUSTOMER_GRAPH_READ_CREDENTIAL_VERSION;

  captured.length = 0;
  executeMock.mockReset();
  outsideDbContextCalls.count = 0;

  // loadIntegration -> integration row; loadMappings -> the pinned org.
  // db.execute returns the rows for SELECTs and [] for writes.
  executeMock.mockImplementation(async (statement: CapturedSql) => {
    if (statement.text.includes('FROM cipp_integrations')) return [integrationRow];
    if (statement.text.includes('FROM cipp_tenant_mappings')) return [mappingRow];
    if (statement.text.includes('INSERT INTO m365_connections') && connectionWriteFails) {
      throw new Error('new row violates check constraint');
    }
    return [];
  });

  tenantFilterOf.mockReturnValue({ domain: 'dove.onmicrosoft.com', tenantId: TENANT_ID });
  fetchJson.mockResolvedValue([{ displayName: 'Dove', tenantName: 'Dove', Excluded: 'no' }]);
}

const connectionInserts = () => captured.filter((c) => c.text.includes('INSERT INTO m365_connections'));

describe('syncCippIntegration — m365_connections credential shape', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes the inline secret under legacy-direct, not customer-graph-read', async () => {
    stubSync();
    await syncCippIntegration(INTEGRATION_ID);

    const inserts = connectionInserts();
    expect(inserts).toHaveLength(1);
    const insert = inserts[0]!;
    // The check constraint only allows a raw client_secret with a null
    // vault_ref on legacy-direct.
    expect(insert.text).toContain("'legacy-direct', 'client-secret-legacy', 'legacy-direct'");
    expect(insert.text).not.toContain("'customer-graph-read'");
    // The sealed integration secret is decrypted into client_secret.
    expect(insert.values).toContain('decrypted:sealed-entra-secret');
    // No vault columns on this branch.
    expect(insert.text).toContain('vault_ref, credential_version');
  });

  it('writes the vault shape when a vault ref and credential version are configured', async () => {
    stubSync({
      vaultRef: 'https://breeze-vault.vault.azure.net/secrets/m365-customer-graph-read/abc123',
      credentialVersion: 'abc123',
    });
    await syncCippIntegration(INTEGRATION_ID);

    const inserts = connectionInserts();
    expect(inserts).toHaveLength(1);
    const insert = inserts[0]!;
    expect(insert.text).toContain("'customer-graph-read', 'application-certificate', 'customer-graph-read'");
    expect(insert.values).toContain('https://breeze-vault.vault.azure.net/secrets/m365-customer-graph-read/abc123');
    // The inline secret must NOT be written alongside the vault ref.
    expect(insert.values).not.toContain('decrypted:sealed-entra-secret');
  });

  it('runs the connection write outside the held transaction', async () => {
    stubSync();
    await syncCippIntegration(INTEGRATION_ID);

    // The sync itself wraps in runOutsideDbContext, and the side write wraps
    // again so its failure cannot abort the tenant's held transaction.
    expect(outsideDbContextCalls.count).toBeGreaterThanOrEqual(2);
  });

  it('keeps the tenant sync alive when the connection write fails', async () => {
    stubSync({ connectionWriteFails: true });
    const result = await syncCippIntegration(INTEGRATION_ID);

    // The connection insert died, but the tenant's own rows still landed.
    expect(result.ok).toBe(true);
    expect(captured.some((c) => c.text.includes('INSERT INTO cipp_tenant_mappings'))).toBe(true);
    expect(connectionInserts()).toHaveLength(1);
  });
});