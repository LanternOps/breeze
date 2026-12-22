import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

import {
  columnAad,
  encryptedColumnRegistry,
  encryptColumnValueForWrite,
  reencryptRegisteredSecrets,
  transformEncryptedColumnValue,
  UNIFI_KEY_COLUMN_SPEC,
} from './encryptedColumnRegistry';
import { decryptForColumn, decryptSecret, encryptSecret } from './secretCrypto';
import { countPlaintextSecretValues } from './encryptedColumnTransform';
import { decryptNotificationChannelConfig } from './notificationChannelSecrets';

const ENV_KEYS = [
  'APP_ENCRYPTION_KEY',
  'APP_ENCRYPTION_KEY_ID',
  'APP_ENCRYPTION_KEYRING',
  'JWT_SECRET',
  'SESSION_SECRET',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function setEncryptionEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
}

/**
 * One table with one row, answering by SQL text: the walker's key proof reads
 * the table before the walk reads it again. `onUpdate` answers the UPDATE.
 */
async function oneRowExecutor(row: { id: string; value: unknown }, onUpdate: (query: any) => unknown[] = () => [{ updated: 1 }]) {
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  const executor = {
    execute: vi.fn(async (query: any) => {
      const compiled = dialect.sqlToQuery(query);
      if (compiled.sql.includes('to_regclass')) return [{ present: true }];
      if (/^\s*UPDATE/i.test(compiled.sql)) return onUpdate(query);
      return compiled.params.includes('00000000-0000-0000-0000-000000000000') ? [row] : [];
    }),
  };
  return executor;
}

describe('encryptedColumnRegistry', () => {
  beforeEach(() => {
    setEncryptionEnv();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('registers the EDR provider secret columns with row-bound AAD (#8165)', () => {
    // A ciphertext pasted into another partner's connection / tenant row must
    // not decrypt, so every EDR secret column binds its AAD to the row id.
    for (const [table, column] of [
      ['edr_connections', 'credentials_encrypted'],
      ['edr_connections', 'webhook_secret_encrypted'],
      ['edr_tenants', 'installer_secret_encrypted'],
    ] as const) {
      const spec = encryptedColumnRegistry.find((c) => c.table === table && c.column === column);
      expect(spec, `${table}.${column} missing from encryptedColumnRegistry`).toBeDefined();
      expect(spec).toMatchObject({ kind: 'text', aadBinding: 'row' });
    }
  });

  it('device_network_isolations.break_glass_secret_enc is row-bound (#10089)', () => {
    // A break-glass secret pasted onto another episode's row must not decrypt there: its HMAC codes would
    // release a different device. Key rotation must also reach it, or a retired key strands the secret.
    const spec = encryptedColumnRegistry.find(
      (c) => c.table === 'device_network_isolations' && c.column === 'break_glass_secret_enc',
    );
    expect(spec, 'device_network_isolations.break_glass_secret_enc missing from encryptedColumnRegistry').toBeDefined();
    expect(spec).toMatchObject({ kind: 'text', aadBinding: 'row' });
    expect(spec?.idColumn).toBeUndefined();
  });

  it('flows.webhook_secret_encrypted is row-bound', () => {
    // A flow's webhook signing secret pasted onto another flow's row must not decrypt.
    const spec = encryptedColumnRegistry.find((c) => c.table === 'flows' && c.column === 'webhook_secret_encrypted');
    expect(spec, 'flows.webhook_secret_encrypted missing from encryptedColumnRegistry').toBeDefined();
    expect(spec).toMatchObject({ kind: 'text', aadBinding: 'row', aadTag: 'flows.webhook_secret_encrypted' });
  });

  it('registers the ticket import source credential with row-bound AAD (#8313 W4)', () => {
    const spec = encryptedColumnRegistry.find(
      (c) => c.table === 'ticket_import_sources' && c.column === 'credentials_encrypted',
    );
    expect(spec).toMatchObject({ kind: 'text', aadBinding: 'row' });
    // Row-bound columns have a dedicated writer (sourceCredentials.ts); the
    // generic write helper must refuse them.
    expect(() => encryptColumnValueForWrite('ticket_import_sources', 'credentials_encrypted', '{}')).toThrow();
  });

  it('transforms text columns from legacy ciphertext to the active v2 key id', () => {
    setEncryptionEnv({ APP_ENCRYPTION_KEY: 'legacy-key-material' });
    const legacyCiphertext = encryptSecret('legacy-secret');

    setEncryptionEnv({
      APP_ENCRYPTION_KEY: 'legacy-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ current: 'current-key-material' }),
    });

    const transformed = transformEncryptedColumnValue({
      table: 'sso_providers',
      column: 'client_secret',
      kind: 'text',
      description: 'test',
    }, legacyCiphertext);

    expect(transformed).toMatch(/^enc:v2:current:/);
    expect(decryptSecret(transformed as string)).toBe('legacy-secret');
  });

  it('recursively rotates encrypted JSON values without changing non-secret plaintext', () => {
    setEncryptionEnv({
      APP_ENCRYPTION_KEY: 'old-key-material',
      APP_ENCRYPTION_KEY_ID: 'old',
    });
    const oldCiphertext = encryptSecret('old-token');

    setEncryptionEnv({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material' }),
    });

    const transformed = transformEncryptedColumnValue({
      table: 'notification_channels',
      column: 'config',
      kind: 'json',
      description: 'test',
    }, {
      label: 'do-not-encrypt',
      nested: { authToken: oldCiphertext },
    }) as { label: string; nested: { authToken: string } };

    expect(transformed.label).toBe('do-not-encrypt');
    expect(transformed.nested.authToken).toMatch(/^enc:v2:current:/);
    expect(decryptSecret(transformed.nested.authToken)).toBe('old-token');
  });

  describe('first encryption with no APP_ENCRYPTION_KEY_ID (the shipped default)', () => {
    // Every other case in this file sets APP_ENCRYPTION_KEY_ID, which is why
    // this path went uncovered: plaintext was routed through reencryptSecret,
    // whose missing-key-id guard throws and fails the write.

    it('seals a plaintext text column to v1 instead of throwing', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'legacy-key-material' });

      const transformed = transformEncryptedColumnValue({
        table: 'device_recovery_keys',
        column: 'encrypted_key',
        kind: 'text',
        description: 'test',
      }, 'plaintext-recovery-key');

      expect(transformed).toMatch(/^enc:v1:/);
      expect(decryptSecret(transformed as string)).toBe('plaintext-recovery-key');
    });

    it('seals a plaintext JSON secret field to v1 and leaves non-secrets alone', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'legacy-key-material' });

      const transformed = transformEncryptedColumnValue({
        table: 'notification_channels',
        column: 'config',
        kind: 'json',
        description: 'test',
      }, {
        label: 'do-not-encrypt',
        nested: { apiKey: 'plaintext-api-key' },
      }) as { label: string; nested: { apiKey: string } };

      expect(transformed.label).toBe('do-not-encrypt');
      expect(transformed.nested.apiKey).toMatch(/^enc:v1:/);
      expect(decryptSecret(transformed.nested.apiKey)).toBe('plaintext-api-key');
    });

    it('seals plaintext entries of a text-array column to v1', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'legacy-key-material' });

      const transformed = transformEncryptedColumnValue({
        table: 'discovery_profiles',
        column: 'snmp_communities',
        kind: 'text-array',
        description: 'test',
      }, ['public', 'private']) as string[];

      expect(transformed).toHaveLength(2);
      for (const entry of transformed) {
        expect(entry).toMatch(/^enc:v1:/);
      }
      expect(transformed.map((e) => decryptSecret(e))).toEqual(['public', 'private']);
    });

    it('still rotates to the active key id when one IS configured', () => {
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const transformed = transformEncryptedColumnValue({
        table: 'device_recovery_keys',
        column: 'encrypted_key',
        kind: 'text',
        description: 'test',
      }, 'plaintext-recovery-key');

      expect(transformed).toMatch(/^enc:v2:current:/);
      expect(decryptSecret(transformed as string)).toBe('plaintext-recovery-key');
    });

    it('leaves existing ciphertext untouched when no key id is configured', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'legacy-key-material' });
      const existing = encryptSecret('already-sealed');

      const transformed = transformEncryptedColumnValue({
        table: 'device_recovery_keys',
        column: 'encrypted_key',
        kind: 'text',
        description: 'test',
      }, existing);

      expect(transformed).toBe(existing);
    });
  });

  it('supports dry-run batch stats without writing updates', async () => {
    setEncryptionEnv({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
    });
    const executor = await oneRowExecutor({ id: '11111111-1111-1111-1111-111111111111', value: 'plaintext-secret' });

    const stats = await reencryptRegisteredSecrets({
      dryRun: true,
      executor,
      registry: [{ table: 'webhooks', column: 'secret', kind: 'text', description: 'test' }],
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      allowUnprovenActiveKey: true,
    });

    expect(stats.scanned).toBe(1);
    expect(stats.changed).toBe(1);
    expect(stats.updated).toBe(0);
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    const statements = executor.execute.mock.calls.map(([q]) => dialect.sqlToQuery(q as any).sql);
    expect(statements.some((text) => /^\s*SELECT/i.test(text))).toBe(true);
    expect(statements.filter((text) => /^\s*UPDATE/i.test(text))).toHaveLength(0);
  });

  it('never overwrites a value that changed after it was read (compare-and-set), counting it as contended', async () => {
    setEncryptionEnv({ APP_ENCRYPTION_KEY: 'current-key-material', APP_ENCRYPTION_KEY_ID: 'current' });
    const rowId = '44444444-4444-4444-8444-444444444444';
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    const updates: Array<{ sql: string; params: unknown[] }> = [];
    const executor = await oneRowExecutor({ id: rowId, value: { bucket: 'b', password: 'plaintext-secret' } }, (query) => {
      updates.push(dialect.sqlToQuery(query));
      return []; // a concurrent save changed the row: the compare matched nothing
    });

    const stats = await reencryptRegisteredSecrets({
      dryRun: false,
      executor,
      registry: [{ table: 'backup_configs', column: 'provider_config', kind: 'json', description: 'test' }],
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      allowUnprovenActiveKey: true,
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]!.sql).toMatch(/"provider_config" = \$\d+::jsonb/);
    expect(updates[0]!.params).toContain(JSON.stringify({ bucket: 'b', password: 'plaintext-secret' }));
    expect(stats.changed).toBe(1);
    expect(stats.updated).toBe(0);
    expect(stats.contended).toBe(1);
    expect(stats.errors).toEqual([]);
  });

  it('a failed update puts no sealed value into the run\'s errors or log lines', async () => {
    setEncryptionEnv({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material', current: 'current-key-material' }),
    });
    const sealedNow = encryptSecret('already-current')!;
    setEncryptionEnv({ APP_ENCRYPTION_KEY: 'old-key-material', APP_ENCRYPTION_KEY_ID: 'old' });
    const sealedOld = encryptSecret('rotate-me')!;
    setEncryptionEnv({
      APP_ENCRYPTION_KEY: 'current-key-material',
      APP_ENCRYPTION_KEY_ID: 'current',
      APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material', current: 'current-key-material' }),
    });
    const { DrizzleQueryError } = await import('drizzle-orm/errors');
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    const rows = [
      { id: '77777777-7777-4777-8777-777777777771', value: sealedNow },
      { id: '77777777-7777-4777-8777-777777777772', value: sealedOld },
    ];
    const executor = {
      execute: vi.fn(async (query: any) => {
        const compiled = dialect.sqlToQuery(query);
        if (compiled.sql.includes('to_regclass')) return [{ present: true }];
        if (/^\s*UPDATE/i.test(compiled.sql)) {
          // The driver's error message carries the statement and every parameter.
          const cause = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
          throw new DrizzleQueryError(compiled.sql, compiled.params, cause);
        }
        return compiled.params.includes('00000000-0000-0000-0000-000000000000') ? rows : [];
      }),
    };
    const logged: string[] = [];
    const record = (line: string) => { logged.push(line); };

    const stats = await reencryptRegisteredSecrets({
      dryRun: false,
      executor,
      registry: [{ table: 'webhooks', column: 'secret', kind: 'text', readersPassBinding: true, description: 'test' }],
      logger: { log: record, warn: record, error: record },
    });

    expect(stats.errors).toHaveLength(1);
    expect(stats.errors[0]!.error).toMatch(/database error \(SQLSTATE 55P03\)/);
    const output = JSON.stringify(stats) + logged.join('\n');
    expect(output).not.toMatch(/enc:v\d:[A-Za-z0-9._-]+:[A-Za-z0-9_-]{8}/);
    expect(output).not.toContain(sealedOld.slice(-16));
  });

  describe('webhook header values', () => {
    const spec = () => encryptedColumnRegistry.find((s) => s.table === 'webhooks' && s.column === 'headers')!;

    it('counts a plain header value in either stored shape, never the header names', () => {
      expect(countPlaintextSecretValues(spec(), [{ key: 'Authorization', value: 'Bearer plain-value' }])).toBe(1);
      expect(countPlaintextSecretValues(spec(), { Authorization: 'Bearer plain-value', 'X-Api': 'plain-2' })).toBe(2);
      expect(countPlaintextSecretValues(spec(), [{ key: 'Authorization', value: '' }])).toBe(0);
    });

    it('does not count a sealed header value', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'k'.repeat(32) });
      const sealed = encryptSecret('Bearer x', { aad: columnAad(spec()) })!;
      expect(countPlaintextSecretValues(spec(), [{ key: 'Authorization', value: sealed }])).toBe(0);
    });
  });

  describe('moved column keeps its AAD tag (#6379)', () => {
    it('notification channel config is registered on notification_channel_configs under the old notification_channels.config tag', () => {
      const spec = encryptedColumnRegistry.find((s) => s.table === 'notification_channel_configs' && s.column === 'config');
      expect(spec).toBeDefined();
      expect(spec!.idColumn).toBe('channel_id');
      expect(columnAad(spec!)).toBe('notification_channels.config');
      // Contract step (#7028): the legacy notification_channels.config column is
      // dropped, so the key-rotation walker must no longer target it (an entry
      // would fail with 42703 at rotation time).
      const legacy = encryptedColumnRegistry.filter((s) => s.table === 'notification_channels');
      expect(legacy).toEqual([]);
    });

    it('a value rotated by the walker under the moved spec decrypts on the read path', () => {
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });
      const previous = process.env.ENABLE_AAD_V3;
      process.env.ENABLE_AAD_V3 = 'true';
      try {
        const spec = encryptedColumnRegistry.find((s) => s.table === 'notification_channel_configs')!;
        const rotated = transformEncryptedColumnValue(spec, { webhookUrl: 'https://hooks.slack.example/s3cret' }, 'channel-1') as {
          webhookUrl: string;
        };
        expect(rotated.webhookUrl).toMatch(/^enc:v3:current:/);
        // The read path (notificationChannelSecrets) decrypts under the old tag.
        expect(decryptForColumn('notification_channels', 'config', rotated.webhookUrl)).toBe('https://hooks.slack.example/s3cret');
        expect(decryptNotificationChannelConfig('slack', rotated)).toEqual({ webhookUrl: 'https://hooks.slack.example/s3cret' });
      } finally {
        if (previous === undefined) delete process.env.ENABLE_AAD_V3;
        else process.env.ENABLE_AAD_V3 = previous;
      }
    });
  });

  describe('unifi_integration_keys keeps the legacy unifi_integrations AAD tag (#11808)', () => {
    it('is registered column-bound under the legacy tag', () => {
      expect(columnAad(UNIFI_KEY_COLUMN_SPEC)).toBe('unifi_integrations.api_key_encrypted');
      expect('aadBinding' in UNIFI_KEY_COLUMN_SPEC).toBe(false);
      expect(encryptedColumnRegistry).toContain(UNIFI_KEY_COLUMN_SPEC);
    });

    it('a key sealed the way upsertConnection seals it survives the rotation transform and still decrypts', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'old-key-material', APP_ENCRYPTION_KEY_ID: 'old' });
      // unifiConnectionService.upsertConnection seals with this exact AAD.
      const sealed = encryptSecret('unifi-site-manager-key', { aad: 'unifi_integrations.api_key_encrypted' })!;
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
        APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material', current: 'current-key-material' }),
      });
      const previous = process.env.ENABLE_AAD_V3;
      process.env.ENABLE_AAD_V3 = 'true';
      try {
        const rotated = transformEncryptedColumnValue(UNIFI_KEY_COLUMN_SPEC, sealed) as string;
        expect(rotated).toMatch(/^enc:v3:current:/);
        expect(decryptSecret(rotated, { aad: columnAad(UNIFI_KEY_COLUMN_SPEC) })).toBe('unifi-site-manager-key');
        // The new table's own name is NOT the AAD: deriving it from there fails.
        expect(() => decryptForColumn('unifi_integration_keys', 'api_key_encrypted', rotated)).toThrow();
      } finally {
        if (previous === undefined) delete process.env.ENABLE_AAD_V3;
        else process.env.ENABLE_AAD_V3 = previous;
      }
    });
  });

  describe('partner AI connections keep the legacy partner_llm_configs AAD tag (#7600 W02)', () => {
    const connectionSpec = () => encryptedColumnRegistry.find((s) => s.table === 'partner_ai_connections' && s.column === 'api_key_encrypted')!;
    const rowId = '22222222-2222-4222-8222-222222222222';

    it('is registered row-bound under the legacy tag', () => {
      expect(connectionSpec()).toMatchObject({ kind: 'text', aadBinding: 'row', aadTag: 'partner_llm_configs.api_key_encrypted' });
      expect(columnAad(connectionSpec(), rowId)).toBe(`partner_llm_configs.api_key_encrypted:${rowId}`);
    });

    it('a legacy ciphertext decrypts under the connection spec for the same id, and only that id', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'current-key-material', APP_ENCRYPTION_KEY_ID: 'current' });
      const sealed = transformEncryptedColumnValue(connectionSpec(), 'sk-ant-api03-legacy', rowId) as string;
      expect(decryptSecret(sealed, { aad: columnAad(connectionSpec(), rowId) })).toBe('sk-ant-api03-legacy');
      expect(() => decryptSecret(sealed, { aad: columnAad(connectionSpec(), '33333333-3333-4333-8333-333333333333') })).toThrow();
    });

    it('the rotation walker re-seals a connection key under the legacy tag + row id', async () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'old-key-material', APP_ENCRYPTION_KEY_ID: 'old' });
      const sealedOld = transformEncryptedColumnValue(connectionSpec(), 'sk-ant-api03-rotate', rowId) as string;
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
        APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material', current: 'current-key-material' }),
      });
      const executor = await oneRowExecutor({ id: rowId, value: sealedOld });
      const stats = await reencryptRegisteredSecrets({
        dryRun: false,
        executor,
        registry: [connectionSpec()],
        logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        allowUnprovenActiveKey: true,
      });
      expect(stats.errors).toEqual([]);
      expect(stats.updated).toBe(1);
      // Whatever the walker sealed decrypts under the connection spec for the same row.
      const resealed = transformEncryptedColumnValue(connectionSpec(), sealedOld, rowId) as string;
      expect(resealed).toMatch(/^enc:v3:current:/);
      expect(decryptSecret(resealed, { aad: columnAad(connectionSpec(), rowId) })).toBe('sk-ant-api03-rotate');
    });
  });

  describe('row-bound AAD (#3409)', () => {
    const rowSpec = {
      table: 'tenant_variables',
      column: 'value',
      kind: 'text' as const,
      aadBinding: 'row' as const,
      description: 'test',
    };

    it('columnAad appends the row id for row-bound specs only', () => {
      expect(columnAad(rowSpec, 'row-1')).toBe('tenant_variables.value:row-1');
      expect(columnAad({ ...rowSpec, aadBinding: 'column' }, 'row-1')).toBe('tenant_variables.value');
      expect(columnAad({ table: 'webhooks', column: 'secret', kind: 'text', description: 't' })).toBe('webhooks.secret');
    });

    it('refuses to derive an AAD for a row-bound spec without a row id', () => {
      expect(() => columnAad(rowSpec)).toThrow(/row id/i);
      expect(() => transformEncryptedColumnValue(rowSpec, 'plaintext')).toThrow(/row id/i);
    });

    it('encryptColumnValueForWrite refuses registered row-bound columns', () => {
      // Sealing without the row id would produce a value nothing can decrypt.
      expect(() => encryptColumnValueForWrite('tenant_variables', 'value', 'plaintext')).toThrow(/row id/i);
    });

    it('binds the ciphertext to its row: another row id cannot decrypt it', () => {
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });

      const sealed = transformEncryptedColumnValue(rowSpec, 'super-secret', 'row-1') as string;
      expect(sealed).toMatch(/^enc:v3:current:/);
      expect(decryptSecret(sealed, { aad: columnAad(rowSpec, 'row-1') })).toBe('super-secret');
      expect(() => decryptSecret(sealed, { aad: columnAad(rowSpec, 'row-2') })).toThrow();
    });

    it('applies the binding without ENABLE_AAD_V3 — the flag day only governs pre-existing v2 columns', () => {
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
      });
      delete process.env.ENABLE_AAD_V3;

      const sealed = transformEncryptedColumnValue(rowSpec, 'super-secret', 'row-1') as string;
      expect(sealed).toMatch(/^enc:v3:/);

      // A column-bound spec in the same configuration stays v2.
      const columnBound = transformEncryptedColumnValue(
        { table: 'webhooks', column: 'secret', kind: 'text', description: 'test' },
        'super-secret',
      ) as string;
      expect(columnBound).toMatch(/^enc:v2:/);
    });

    it('the rotation walker rebuilds the row binding instead of corrupting it', async () => {
      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'old-key-material',
        APP_ENCRYPTION_KEY_ID: 'old',
      });
      const rowId = '11111111-1111-1111-1111-111111111111';
      const sealedUnderOldKey = transformEncryptedColumnValue(rowSpec, 'super-secret', rowId) as string;

      setEncryptionEnv({
        APP_ENCRYPTION_KEY: 'current-key-material',
        APP_ENCRYPTION_KEY_ID: 'current',
        APP_ENCRYPTION_KEYRING: JSON.stringify({ old: 'old-key-material', current: 'current-key-material' }),
      });

      const updates: unknown[] = [];
      const executor = await oneRowExecutor({ id: rowId, value: sealedUnderOldKey }, (query) => {
        updates.push(query);
        return [{ updated: 1 }];
      });

      const stats = await reencryptRegisteredSecrets({
        dryRun: false,
        executor,
        registry: [rowSpec],
        logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        allowUnprovenActiveKey: true,
      });

      expect(stats.errors).toEqual([]);
      expect(stats.updated).toBe(1);
      expect(updates).toHaveLength(1);
    });
  });

  describe('notification settings secrets in partners/organizations.settings', () => {
    const SLACK = 'https://hooks.slack.example/services/T000/B000/abcdef';
    const EXTRA = 'https://hooks.example.com/incoming/abc?token=xyz';

    it.each(['partners', 'organizations'] as const)(
      'seals the Slack URL, Pushover credentials and extra webhook URLs in %s.settings.notifications',
      (table) => {
        setEncryptionEnv({ APP_ENCRYPTION_KEY: 'current-key-material', APP_ENCRYPTION_KEY_ID: 'current' });

        const sealed = encryptColumnValueForWrite(table, 'settings', {
          notifications: {
            slackWebhookUrl: SLACK,
            slackChannel: '#ops-alerts',
            pushoverAppToken: 'azGDORePK8gMaC0QOYAMyEEuzJnyUi',
            pushoverDefaultUser: 'uQiRzpo4DXghDmr9QzzfQu27cmVRsG',
            pushoverDefaultSound: 'pushover',
            webhooks: [EXTRA, ''],
          },
        }) as { notifications: Record<string, unknown> };

        const n = sealed.notifications;
        expect(n.slackChannel).toBe('#ops-alerts');
        expect(n.pushoverDefaultSound).toBe('pushover');
        for (const field of ['slackWebhookUrl', 'pushoverAppToken', 'pushoverDefaultUser'] as const) {
          expect(n[field]).toMatch(/^enc:v2:current:/);
        }
        const webhooks = n.webhooks as string[];
        expect(webhooks[0]).toMatch(/^enc:v2:current:/);
        expect(webhooks[1]).toBe('');
        expect(JSON.stringify(sealed)).not.toContain('hooks.');
        expect(decryptForColumn(table, 'settings', n.slackWebhookUrl as string)).toBe(SLACK);
        expect(decryptForColumn(table, 'settings', webhooks[0])).toBe(EXTRA);
        expect(decryptForColumn(table, 'settings', n.pushoverAppToken as string)).toBe('azGDORePK8gMaC0QOYAMyEEuzJnyUi');
      },
    );

    it('treats `webhooks` as a secret only under notifications, not wherever the key appears', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'current-key-material', APP_ENCRYPTION_KEY_ID: 'current' });

      const value = {
        webhooks: ['webhook-id-1'],
        ticketing: { webhooks: ['ticket.created'] },
        monitoring: { webhooks: { enabled: true, endpoints: [{ id: 'e1', name: 'Ops' }] } },
      };
      expect(encryptColumnValueForWrite('partners', 'settings', value)).toEqual(value);
    });

    it('applies the settings paths only to the settings columns', () => {
      setEncryptionEnv({ APP_ENCRYPTION_KEY: 'current-key-material', APP_ENCRYPTION_KEY_ID: 'current' });

      const value = { notifications: { slackWebhookUrl: 'https://example.com/x', webhooks: ['https://example.com/y'] } };
      expect(encryptColumnValueForWrite('psa_connections', 'credentials', value)).toEqual(value);
    });
  });
});
