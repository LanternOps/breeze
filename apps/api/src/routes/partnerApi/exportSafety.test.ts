import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  buildSafeBlockedRecord,
  canonicalJsonStringify,
  computePartnerExportRevision,
  inspectCredentialSyntax,
  inspectDefinitionForSecrets,
  maskSecretLikeText,
  PARTNER_EXPORT_MASK,
  PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH,
  safelyExportDefinition,
  safelyExportMaskedDefinition,
} from './exportSafety';

const ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

describe('canonical partner export revisions', () => {
  it('orders object keys recursively and produces stable SHA-256 revisions', () => {
    const first = {
      z: true,
      nested: { beta: 2, alpha: 1 },
      list: [{ right: 'r', left: 'l' }],
    };
    const reordered = {
      list: [{ left: 'l', right: 'r' }],
      nested: { alpha: 1, beta: 2 },
      z: true,
    };

    expect(canonicalJsonStringify(first)).toBe(canonicalJsonStringify(reordered));
    expect(computePartnerExportRevision(first)).toBe(computePartnerExportRevision(reordered));
    expect(computePartnerExportRevision(first)).toMatch(/^[a-f0-9]{64}$/);
    expect(computePartnerExportRevision({ ...first, list: [...first.list].reverse() }))
      .toBe(computePartnerExportRevision(first));
    expect(computePartnerExportRevision({ list: [1, 2] }))
      .not.toBe(computePartnerExportRevision({ list: [2, 1] }));
  });
});

describe('recursive export safety', () => {
  const embeddedCredential = 'QWxhZGRpbjpvcGVuIHNlc2FtZQ9xY7vK2mN4pR8sT6uV0wX3zA5bC7dE';
  const maxInspectableStringLength = 12_288;

  it.each([
    ['password', { nested: { password: 'ordinary-looking-value' } }],
    ['providerConfig', { steps: [{ options: { providerConfig: {} } }] }],
    ['authorization', { headers: { Authorization: 'ordinary-looking-value' } }],
    ['privateKey', { private_key: 'ordinary-looking-value' }],
    ['token', { inputs: [{ apiToken: 'ordinary-looking-value' }] }],
    ['encryptionKey', { storage: { encryptionKey: 'ordinary-looking-value' } }],
  ])('rejects forbidden field name %s at arbitrary depth', (_name, definition) => {
    expect(inspectDefinitionForSecrets(definition)).toMatchObject({
      safe: false,
      reason: 'secret_detected',
    });
  });

  it.each([
    ['credential URL', { endpoint: 'https://operator:hunter2@example.test/api' }],
    ['bearer authorization', { command: 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456"' }],
    ['private key', { content: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----' }],
    ['provider token', { value: 'ghp_abcdefghijklmnopqrstuvwxyz1234567890' }],
    ['high entropy', { value: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' }],
    ['bounded long high entropy', { value: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.repeat(100) }],
  ])('rejects bounded secret pattern: %s', (_name, definition) => {
    expect(inspectDefinitionForSecrets(definition)).toMatchObject({
      safe: false,
      reason: 'secret_detected',
    });
  });

  it.each([
    ['shell password', { content: 'password=hunter2' }],
    ['compound database password', { content: 'DB_PASSWORD=hunter2' }],
    ['compound local admin password', { content: 'LOCAL_ADMIN_PASSWORD=Summer2026!' }],
    ['exported API key', { content: "export API_KEY='ordinary-low-entropy'" }],
    ['quoted CMD set', { content: 'set "PASSWORD=hunter2"' }],
    ['CMD setx', { content: 'setx PASSWORD hunter2' }],
    ['compound CMD setx', { content: 'setx DB_PASSWORD hunter2' }],
    ['machine CMD setx', { content: 'setx /M DB_PASSWORD hunter2' }],
    ['JSON password', { content: '{"password":"hunter2"}' }],
    ['compound JSON password', { content: '{"DB_PASSWORD": "hunter2"}' }],
    ['PowerShell password', { content: "$Password = 'Summer2026!'" }],
    ['PowerShell secure string', { content: "ConvertTo-SecureString 'Summer2026!' -AsPlainText -Force" }],
    ['PowerShell named secure string', { content: "ConvertTo-SecureString -String 'Summer2026!' -AsPlainText -Force" }],
    ['PowerShell reordered secure string', { content: "ConvertTo-SecureString -AsPlainText -Force -String 'Summer2026!'" }],
    ['database URI userinfo', { content: 'DATABASE_URL=postgres://admin:hunter2@db.example/app' }],
    ['recovery key assignment', { content: 'RECOVERY_KEY=ABC-123' }],
    ['authorization assignment', { content: 'Authorization = Basic dXNlcjpwYXNz' }],
    ['credential value suffix assignment', { content: 'PASSWORD_VALUE=hunter2' }],
    ['token backup suffix assignment', { content: 'TOKEN_BACKUP=hunter2' }],
    ['quoted credential token', { content: 'echo "PASSWORD=hunter2"' }],
    ['CLI credential assignment', { content: 'mysql --password=hunter2' }],
    ['CLI credential argument', { content: 'tool --password hunter2' }],
    ['compound CLI credential argument', { content: 'tool --api-key hunter2' }],
    ['PowerShell credential argument', { content: 'pwsh -Password hunter2' }],
  ])('rejects low-entropy credential assignment syntax: %s', (_name, definition) => {
    expect(inspectDefinitionForSecrets(definition)).toMatchObject({
      safe: false,
      reason: 'secret_detected',
    });
  });

  it.each([
    'echo rotate the local account every 90 days',
    'ACCOUNT_NAME',
    'setx INSTALL_MODE production',
    'ConvertTo-SecureString $encryptedBlob',
    'DATABASE_URL=postgres://db.example/app',
    '{"rotationPolicy":"rotate_every_90_days"}',
  ])('allows nearby benign script content: %s', (content) => {
    expect(inspectDefinitionForSecrets({ content })).toEqual({ safe: true });
  });

  it.each([
    'local_admin_password', 'backup-api-token', 'serviceCredential',
    'recovery_key', 'bitlocker_recovery_key', 'password_value',
    'credential_value', 'secret_note', 'token_backup',
  ])
    ('rejects a secret-semantic identifier value: %s', (fieldKey) => {
      expect(inspectDefinitionForSecrets({ fieldKey, value: 'Summer2026!' })).toMatchObject({
        safe: false,
        reason: 'secret_detected',
      });
    });

  it('keeps credential syntax inspection linear at the maximum inspectable size', () => {
    const content = 'echo ordinary setting; '.repeat(1000)
      .slice(0, PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH)
      .padEnd(PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH, '.');
    const result = inspectCredentialSyntax(content);
    expect(result.secretLike).toBe(false);
    expect(result.operations).toBeLessThanOrEqual(content.length * 3 + 10);
  });

  it('fails closed when the tokenizer budget is exhausted before a credential assignment', () => {
    const content = `${'='.repeat(10_001)}PASSWORD=hunter2`;
    expect(content.length).toBeLessThanOrEqual(PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH);
    const result = inspectCredentialSyntax(content);
    expect(result.secretLike).toBe(true);
    expect(result.operations).toBeLessThanOrEqual(content.length * 3 + 10);
    expect(inspectDefinitionForSecrets({ content })).toMatchObject({
      safe: false,
      reason: 'secret_detected',
    });
  });

  it('trusts only the derived revision field instead of exempting arbitrary hashes', () => {
    const revision = 'a3f15d4c9e78b260a3f15d4c9e78b260a3f15d4c9e78b260a3f15d4c9e78b260';
    expect(inspectDefinitionForSecrets({
      id: ID,
      revision,
      definition: { enabled: true },
    })).toEqual({ safe: true });
    expect(inspectDefinitionForSecrets({
      id: ID,
      checksum: revision,
      definition: { enabled: true },
    })).toMatchObject({ safe: false, reason: 'secret_detected' });
    expect(inspectDefinitionForSecrets({
      id: ID,
      definition: { revision },
    })).toMatchObject({ safe: false, reason: 'secret_detected' });
  });

  it('allows a complete ordinary non-secret configuration definition', () => {
    const definition = {
      name: 'Workstation baseline',
      enabled: true,
      schedule: { timezone: 'America/Denver', days: ['monday', 'wednesday'] },
      endpoint: 'https://packages.example.test/v1',
      retention: { daily: 14, monthly: 6 },
      steps: [
        { type: 'shell', command: 'systemctl enable example-agent' },
        { type: 'verify', expectedExitCode: 0 },
      ],
    };
    expect(inspectDefinitionForSecrets(definition)).toEqual({ safe: true });
    expect(safelyExportDefinition({ resource: 'configuration-policies', id: ID, orgId: ORG_ID }, definition))
      .toEqual({ safe: true, definition });
  });

  it('finds high-entropy credentials embedded in bounded script windows', () => {
    expect(inspectDefinitionForSecrets({
      command: `printf 'starting backup'; curl -H 'X-Credential: ${embeddedCredential}' https://backup.example.test`,
    })).toMatchObject({ safe: false, reason: 'secret_detected' });

    expect(inspectDefinitionForSecrets({
      command: `${'# documentation padding\n'.repeat(300)}export CREDENTIAL=${embeddedCredential}`,
    })).toMatchObject({ safe: false, reason: 'secret_detected' });
  });

  it('does not classify ordinary script text as high-entropy credentials', () => {
    expect(inspectDefinitionForSecrets({
      command: [
        '# install and enable the ordinary monitoring package',
        'curl --fail --location https://packages.example.test/downloads/monitoring-agent.tar.gz',
        'tar -xzf monitoring-agent.tar.gz -C /opt/example-agent',
        'systemctl enable --now example-agent.service',
      ].join('\n'),
    })).toEqual({ safe: true });
  });

  it('fully inspects every permitted string position without former window gaps', () => {
    expect(PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH).toBe(maxInspectableStringLength);
    for (const offset of [4080, 5000, 8170, 10_000]) {
      const command = `${'.'.repeat(offset)}${embeddedCredential}${'.'.repeat(
        maxInspectableStringLength - offset - embeddedCredential.length,
      )}`;
      expect(command).toHaveLength(maxInspectableStringLength);
      expect(inspectDefinitionForSecrets({ command })).toMatchObject({
        safe: false,
        reason: 'secret_detected',
      });
    }
  });

  it('detects an entropy token split around former scan-window boundaries', () => {
    const command = `${' '.repeat(4090)}${embeddedCredential} ordinary trailing script text`;
    expect(inspectDefinitionForSecrets({ command })).toMatchObject({
      safe: false,
      reason: 'secret_detected',
    });
  });

  it('fails closed on secrets placed at multiple former sampled-window gaps', () => {
    for (const offset of [6000, 14_000]) {
      const command = `${'.'.repeat(offset)}${embeddedCredential}`.padEnd(20_000, '.');
      expect(inspectDefinitionForSecrets({ command })).toMatchObject({
        safe: false,
        reason: 'secret_detected',
      });
    }
  });

  it('allows a safe string at the exact limit and blocks every longer string', () => {
    const exactLimit = 'echo ordinary safe script text; '.padEnd(maxInspectableStringLength, '.');
    expect(exactLimit).toHaveLength(maxInspectableStringLength);
    expect(inspectDefinitionForSecrets({ command: exactLimit })).toEqual({ safe: true });

    const overLimit = `${exactLimit}.`;
    expect(overLimit).toHaveLength(maxInspectableStringLength + 1);
    const result = safelyExportDefinition(
      { resource: 'scripts', id: ID, orgId: ORG_ID },
      { command: overLimit },
    );
    expect(result).toMatchObject({
      safe: false,
      blocked: {
        resource: 'scripts',
        id: ID,
        orgId: ORG_ID,
        reason: 'secret_detected',
      },
    });
    expect(result).not.toHaveProperty('definition');
    expect(JSON.stringify(result)).not.toContain(overLimit);
  });

  it('stops immediately after a depth or visited-value limit violation', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let depth = 0; depth < 34; depth += 1) deep = { next: deep };
    let lateGetterRead = false;
    const deepDefinition: Record<string, unknown> = { deep };
    Object.defineProperty(deepDefinition, 'mustNotRead', {
      enumerable: true,
      get() {
        lateGetterRead = true;
        throw new Error('traversal continued after the depth cap');
      },
    });

    expect(() => inspectDefinitionForSecrets(deepDefinition)).not.toThrow();
    expect(inspectDefinitionForSecrets(deepDefinition)).toMatchObject({ safe: false });
    expect(lateGetterRead).toBe(false);

    const sparse = new Array<unknown>(1_000_000);
    let indexedReads = 0;
    const guardedSparse = new Proxy(sparse, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^[0-9]+$/u.test(property)) {
          indexedReads += 1;
          if (indexedReads > 10_010) throw new Error('traversal continued after the visited-value cap');
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => inspectDefinitionForSecrets(guardedSparse)).not.toThrow();
    expect(indexedReads).toBeLessThanOrEqual(10_001);
  });

  it('never dereferences the child that would exceed the visit budget', () => {
    const values = new Array<unknown>(10_000);
    let overBudgetRead = false;
    const guardedValues = new Proxy(values, {
      get(target, property, receiver) {
        if (property === '9999') {
          overBudgetRead = true;
          throw new Error('the 10,001st value was dereferenced');
        }
        return Reflect.get(target, property, receiver);
      },
    });

    let result: ReturnType<typeof safelyExportDefinition> | undefined;
    expect(() => {
      result = safelyExportDefinition(
        { resource: 'scripts', id: ID, orgId: ORG_ID },
        guardedValues,
      );
    }).not.toThrow();
    expect(overBudgetRead).toBe(false);
    expect(result).toMatchObject({
      safe: false,
      blocked: { reason: 'secret_detected' },
    });
    expect(result).not.toHaveProperty('definition');
  });

  it('never dereferences a getter whose child would exceed the depth budget', () => {
    let overDepthRead = false;
    let definition: Record<string, unknown> = {};
    Object.defineProperty(definition, 'overDepth', {
      enumerable: true,
      get() {
        overDepthRead = true;
        throw new Error('the over-depth child was dereferenced');
      },
    });
    for (let depth = 0; depth < 32; depth += 1) definition = { next: definition };

    let result: ReturnType<typeof safelyExportDefinition> | undefined;
    expect(() => {
      result = safelyExportDefinition(
        { resource: 'configuration-policies', id: ID, orgId: ORG_ID },
        definition,
      );
    }).not.toThrow();
    expect(overDepthRead).toBe(false);
    expect(result).toMatchObject({
      safe: false,
      blocked: { reason: 'secret_detected' },
    });
    expect(result).not.toHaveProperty('definition');
  });

  it('rejects the whole definition and emits only safe bounded blocked metadata', () => {
    const definition: Record<string, unknown> = {};
    for (let index = 0; index < 30; index += 1) {
      definition[`nested-${'x'.repeat(300)}-${index}`] = { password: `value-${index}` };
    }
    const result = safelyExportDefinition(
      { resource: 'scripts', id: ID, orgId: ORG_ID },
      definition,
    );

    expect(result.safe).toBe(false);
    if (result.safe) throw new Error('expected blocked result');
    expect(result).toEqual({
      safe: false,
      blocked: buildSafeBlockedRecord(
        { resource: 'scripts', id: ID, orgId: ORG_ID },
        inspectDefinitionForSecrets(definition),
      ),
    });
    expect(result.blocked).toMatchObject({
      resource: 'scripts',
      id: ID,
      orgId: ORG_ID,
      reason: 'secret_detected',
    });
    expect(result.blocked.fieldPaths.length).toBeLessThanOrEqual(20);
    expect(result.blocked.fieldPaths.every((path) => path.length <= 256)).toBe(true);
    expect(result).not.toHaveProperty('definition');
    expect(JSON.stringify(result)).not.toContain('value-');
  });

  it('treats organization external ids and systems as machine observed but labels as customer authored', () => {
    const value = 'kR8xQ2mVp7LnWc4TgYhBz6JdFs1AeNu9XvCiPo3R';
    expect(inspectDefinitionForSecrets({ externalLinks: [{ system: value, externalId: value, label: null }] }, 'organizations')).toEqual({ safe: true });
    expect(inspectDefinitionForSecrets({ externalLinks: [{ system: 'psa', externalId: 'f14ab81d-7c26-4fa5-938b-83cd352dda1f', label: null }] }, 'organizations')).toEqual({ safe: true });
    expect(inspectDefinitionForSecrets({ externalLinks: [{ system: 'psa', externalId: '1', label: value }] }, 'organizations')).toMatchObject({ safe: false });
  });

  it('skips the structural layer on machine-observed inventory fields', () => {
    // A high-entropy-looking device path on device-inventory must NOT block.
    const inventory = { disks: [{ device: '/dev/mapper/ubuntu--vg-ubuntu--lv' }] };
    expect(inspectDefinitionForSecrets(inventory, 'device-inventory')).toEqual({ safe: true });
  });

  it('still runs the structural layer on customer-authored fields', () => {
    // Same shape under scripts (customer-authored) still exercises the layer;
    // an actual embedded credential must block.
    const script = { content: `export TOKEN=${embeddedCredential}` };
    expect(inspectDefinitionForSecrets(script, 'scripts'))
      .toMatchObject({ safe: false, reason: 'secret_detected' });
  });

  it('keeps global pattern + field-name layers on machine-observed fields', () => {
    // A forbidden field name blocks even on an inventory resource.
    expect(inspectDefinitionForSecrets({ apiKey: 'anything' }, 'device-inventory'))
      .toMatchObject({ safe: false, reason: 'secret_detected' });
    // An explicit token pattern blocks even on an inventory resource.
    expect(inspectDefinitionForSecrets(
      { note: 'ghp_A9dK2mQ7xR4tV8wY1zB3cN6fH0jL5pS2uE7g' },
      'device-inventory',
    )).toMatchObject({ safe: false, reason: 'secret_detected' });
  });

  it('defaults to scanning every field when no resource is supplied', () => {
    // Backward-compatible: omitting resource still runs the structural layer.
    // Use a genuinely secret-like token (short delimited paths are correctly safe).
    expect(inspectDefinitionForSecrets({ value: 'kR8xQ2mVp7LnWc4TgYhBz6JdFs1AeNu9XvCiPo3R' }))
      .toMatchObject({ safe: false });
  });

  it('does not flag delimited machine paths embedded in customer-authored script content', () => {
    // Script content (customer-authored, structural layer ON) legitimately
    // contains long device paths. Segment-aware detection must let them pass.
    const script = { content: [
      'mount /dev/mapper/ubuntu--vg-ubuntu--lv /mnt/data',
      'ls -la /var/lib/docker/overlay2/containers',
    ].join('\n') };
    expect(inspectDefinitionForSecrets(script, 'scripts')).toEqual({ safe: true });
  });

  it('flags a random secret token in customer-authored content via the segment detector', () => {
    for (const token of [
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'kR8xQ2mVp7LnWc4TgYhBz6JdFs1AeNu9XvCiPo3R',
      'de305d5475b4431badb2eb6b9e546014aabbccdd',
    ]) {
      expect(inspectDefinitionForSecrets({ value: token }, 'custom-field-values'))
        .toMatchObject({ safe: false, reason: 'secret_detected' });
    }
  });

  it('does not flag a zero-entropy repeated-character run as secret-like', () => {
    // Regression: the placeholder export revision 'a'.repeat(64) is single-case and
    // long but has one distinct character — not key material. Structural layer ON.
    expect(inspectDefinitionForSecrets({ value: 'a'.repeat(64) }, 'custom-field-values'))
      .toEqual({ safe: true });
    // A genuine 40-char single-case hex secret (many distinct chars) still blocks.
    expect(inspectDefinitionForSecrets({ value: 'de305d5475b4431badb2eb6b9e546014aabbccdd' }, 'custom-field-values'))
      .toMatchObject({ safe: false, reason: 'secret_detected' });
  });
});

describe('segment-aware detector corpus', () => {
  // Benign machine-observed strings — must export under an inventory resource.
  const BENIGN = [
    '/dev/mapper/ubuntu--vg-ubuntu--lv',
    '/dev/mapper/vg--data-lv--backups',
    '/dev/mapper/rhel_prod--db01-var--log',
    '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK',
    '/dev/disk/by-id/nvme-Samsung_SSD_980_PRO_1TB',
    '/var/lib/docker/overlay2/containers',
    '/usr/lib/systemd/system/multi-user.target.wants',
    '/opt/microsoft/powershell/7/Modules',
    'DESKTOP-ACCOUNTING-WORKSTATION-04',
    'ubuntu-server-accounting-primary-01',
    'SRV-EXCHANGE-MAILBOX-DATABASE-02',
    'MACBOOKPRO-ENGINEERING-DEPARTMENT',
    'microsoft-visual-cpp-redistributable-2022',
    'veeam_agent_microsoft_windows_backup',
    'Intel_Ethernet_Connection_I219-LM',
    'MICROSOFTCORPORATIONSQLSERVER2022',
    'WindowsServerStandardEditionLicense',
    'DellOptiPlex7090SmallFormFactorDesktop',
    '/dev/disk/by-uuid/a3f15d4c-9e78-4260-a3f1-5d4c9e78b260',
  ];
  // Secret tokens — must block under a customer-authored resource.
  const SECRETS = [
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'ghp_A9dK2mQ7xR4tV8wY1zB3cN6fH0jL5pS2uE7g',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9aBcD',
    'Rk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE5aToPqXo0',
    'AKIAIOSFODNN7EXAMPLEAKIAIOSFODNN7EXAMPLE',
    'a3f15d4c9e78b260a3f15d4c9e78b260a3f15d4c',
    'AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY',
    'kR8xQ2mVp7LnWc4TgYhBz6JdFs1AeNu9XvCiPo3R',
    'T7bK/9wQ2mZ+xR4nV8yL1cP6fH0jS5uE3gA',
  ];

  it('masks every secret token of the corpus completely, alone, in a sentence and in a link', () => {
    for (const secret of SECRETS) {
      expect(maskSecretLikeText(secret)).toBe(PARTNER_EXPORT_MASK);
      expect(maskSecretLikeText(`The key is ${secret} for now.`)).toBe(`The key is ${PARTNER_EXPORT_MASK} for now.`);
      expect(maskSecretLikeText(`See https://example.com/a?x=${secret}&y=1 please`))
        .toBe(`See https://example.com/${PARTNER_EXPORT_MASK} please`);
    }
  });

  it('exports every benign machine-observed string (0 false positives)', () => {
    const blocked = BENIGN.filter((device) =>
      !inspectDefinitionForSecrets({ disks: [{ device }] }, 'device-inventory').safe);
    expect(blocked).toEqual([]);
  });

  it('blocks every secret token in customer-authored content (0 false negatives)', () => {
    const leaked = SECRETS.filter((value) =>
      inspectDefinitionForSecrets({ value }, 'custom-field-values').safe);
    expect(leaked).toEqual([]);
  });

  it('regression: the Ubuntu LVM device path that first broke IPAM reconstruction exports', () => {
    // /dev/mapper/ubuntu--vg-ubuntu--lv is the default Ubuntu Server LVM path.
    expect(inspectDefinitionForSecrets(
      { disks: [{ id: '1', device: '/dev/mapper/ubuntu--vg-ubuntu--lv' }] },
      'device-inventory',
    )).toEqual({ safe: true });
  });

  it('honors the 16-char segment floor and 32-char candidate floor', () => {
    // 15-char unbroken secret-shaped segment inside a 32+ candidate: below segment floor.
    expect(inspectDefinitionForSecrets({ value: 'aB3dE6/gH9jK2mN-pQ4sT7vW0xZ/short' }, 'scripts'))
      .toEqual({ safe: true });
    // Candidate below 32 chars is never inspected structurally.
    expect(inspectDefinitionForSecrets({ value: 'kR8xQ2mVp7LnWc4TgYhB' }, 'scripts'))
      .toEqual({ safe: true });
  });
});

describe('masked export (#15102)', () => {
  const identity = {
    resource: 'tickets' as const,
    id: '00000000-0000-4000-8000-000000000001',
    orgId: '00000000-0000-4000-8000-000000000002',
  };
  const REWRITTEN = 'https://nam02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.com%2Finvoice'
    + '&data=05%7C02%7Cjane%40example.com%7C4f3aB9xQ2mVp7LnWc4TgYhBz6JdFs1AeNu9XvCiPo3RkR8&sdata=Rk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE5aToPqXo0%3D&reserved=0';
  const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  const run = (fields: Record<string, string>) => {
    const content = { id: identity.id, ...fields };
    return safelyExportMaskedDefinition(
      identity,
      { ...content, revision: computePartnerExportRevision(content) } as { revision: string; maskedFields?: string[]; description?: string; content?: string },
      ['description', 'content'],
      z.object({ description: z.string().max(12_000).optional(), content: z.string().max(12_000).optional() }),
    );
  };

  it('returns a record whose only match is a rewritten link, with the link masked and the field named', () => {
    const result = run({ description: `Please check this invoice: ${REWRITTEN}\nThanks, Jane` });
    expect(result.safe).toBe(true);
    if (!result.safe) return;
    expect(result.definition.description)
      .toBe(`Please check this invoice: https://nam02.safelinks.protection.outlook.com/${PARTNER_EXPORT_MASK}\nThanks, Jane`);
    expect(result.definition.maskedFields).toEqual(['description']);
    const { revision, ...content } = result.definition;
    expect(revision).toBe(computePartnerExportRevision(content));
  });

  it('leaves a clean record exactly as it was', () => {
    const result = run({ description: 'The printer is offline. See https://example.com/help' });
    expect(result.safe && result.definition).toMatchObject({ description: 'The printer is offline. See https://example.com/help' });
    expect(result.safe && 'maskedFields' in result.definition).toBe(false);
  });

  it('masks a pasted key beside a rewritten link, also in a comment, where the check is stricter', () => {
    for (const field of ['description', 'content']) {
      const result = run({ [field]: `Link ${REWRITTEN} and ${SECRET}` });
      expect(result.safe, field).toBe(true);
      expect(JSON.stringify(result)).not.toContain('K7MDENG');
      expect(JSON.stringify(result)).not.toContain('sdata');
    }
  });

  it.each([
    ['a known key format', 'AKIAIOSFODNN7EXAMPLE'],
    ['a password', 'password: hunter2'],
    ['a password that is itself masked', `password=${SECRET}x`.replace('=', ' = ')],
    ['a private key', `-----BEGIN PRIVATE KEY-----\n${SECRET}\n-----END PRIVATE KEY-----`],
    ['a link with a password in it', 'https://admin:hunter2@example.com/'],
  ])('still withholds the whole record for %s, also beside a rewritten link', (_name, text) => {
    const result = run({ description: `${text} ${REWRITTEN}` });
    expect(result.safe).toBe(false);
    if (!result.safe) expect(result.blocked.fieldPaths).toEqual(['description']);
  });

  it.each([
    ['below the link, a blank line before the password', `${REWRITTEN}\nPassword:\n\nSummer2026!`],
    ['below the link, the password in a sentence', `${REWRITTEN}\nPassword:\nhunter2 is the login`],
    ['below the link, without a colon', `${REWRITTEN}\nPassword\n\nSummer2026!`],
    ['above the key', `Summer2026!\n\nPassword:\n${SECRET}`],
    ['in a list', `- ${SECRET}\n- db_password:\n\n- Summer2026!`],
    ['at the end of the flagged run', `${SECRET};Password:\n\nSummer2026!`],
  ])('withholds the record when the mask would hide the word in front of a password: %s', (_name, text) => {
    for (const field of ['description', 'content']) {
      const result = run({ [field]: text });
      expect(result.safe, field).toBe(false);
      if (!result.safe) expect(result.blocked.fieldPaths).toEqual([field]);
    }
  });

  it('withholds the record when a field that may not be masked matches', () => {
    expect(run({ description: REWRITTEN, externalTicketUrl: `https://example.com/${SECRET}` }).safe).toBe(false);
  });

  it('leaves no piece of a secret behind', () => {
    // Other characters inside the run, user info before the host, a host that is the secret, a wrapped block.
    expect(maskSecretLikeText(`a!b$${SECRET}#tail9 end`)).toBe(`${PARTNER_EXPORT_MASK} end`);
    expect(maskSecretLikeText(`https://bob:pw9@example.com/${SECRET}`)).toBe(PARTNER_EXPORT_MASK);
    expect(maskSecretLikeText(`https://${'Rk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE5'}.example.com/x`)).toBe(PARTNER_EXPORT_MASK);
    expect(maskSecretLikeText(`${SECRET}\n${SECRET}\nq9Zk==\nRegards`)).toBe(PARTNER_EXPORT_MASK);
    expect(maskSecretLikeText(`${SECRET}\nq9Zk==\nKind regards`)).toBe(`${PARTNER_EXPORT_MASK}\nKind regards`);
  });

  it.each([
    ['plain', (lines: string[]) => lines.join('\n')],
    ['Windows line breaks', (lines: string[]) => lines.join('\r\n')],
    ['indented', (lines: string[]) => lines.join('\n    ')],
    ['quoted in a reply', (lines: string[]) => lines.join('\n> ')],
    ['spaces at the line ends', (lines: string[]) => lines.join('  \n')],
    ['line breaks turned into spaces', (lines: string[]) => lines.join(' ')],
  ])('masks every line of a wrapped key: %s', (_name, wrap) => {
    // The first line has too many delimiters to be flagged by itself; the last is short and has letters only.
    const lines = [
      'PlfezUB+oPWpCf3ViZ/bOjz8aJFBdf/ZIyvfAA+VgHRjhHbO/27IQOAGpT14Ixi2',
      'Rk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE5tRk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE',
      'vDyZmEiVRVhoAeFw',
    ];
    expect(maskSecretLikeText(`Key: ${wrap(lines)}.\nServer01 is down`)).toBe(`Key: ${PARTNER_EXPORT_MASK}\nServer01 is down`);
    expect(maskSecretLikeText(`${wrap(lines)}\n\nThanks, Jane`)).toBe(`${PARTNER_EXPORT_MASK}\n\nThanks, Jane`);
  });

  const FULL = 'Rk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE5tRk9mWv3xQpLz7NcB4dF8hJ2kS6gY1uE';
  // Too many delimiters to be flagged by itself, and shorter than a full line.
  const FIRST = 'PlfezUB+oPWpCf3ViZ/bOjz8aJFBdf/ZIyvfAA+VgHRjhHbO/27IQOAGpT1';

  it.each([
    ['key=', `key=${FIRST}\n${FULL}`, PARTNER_EXPORT_MASK],
    ['Key:', `Key: ${FIRST}\n${FULL}`, `Key: ${PARTNER_EXPORT_MASK}`],
    ['words', `The key is ${FIRST}\n${FULL}`, `The key is ${PARTNER_EXPORT_MASK}`],
    ['a short first piece', `API key: Zk4\n${FULL}`, `API key: ${PARTNER_EXPORT_MASK}`],
    ['line breaks turned into spaces', `Key: ${FIRST} ${FULL}`, `Key: ${PARTNER_EXPORT_MASK}`],
  ])('masks a first line that is shorter because of a label: %s', (_name, text, expected) => {
    expect(maskSecretLikeText(text)).toBe(expected);
  });

  it.each(['abcd', 'WXYZ', 'Abcdefgh', 'qwertzuiopasdfghjklyxcvbnmqwert'])('masks a last line that reads like a word: %s', (tail) => {
    expect(maskSecretLikeText(`${FULL}\n${FULL}\n${tail}`)).toBe(PARTNER_EXPORT_MASK);
    expect(maskSecretLikeText(`${REWRITTEN}\n${tail}\nThanks, Jane`))
      .toBe(`https://nam02.safelinks.protection.outlook.com/${PARTNER_EXPORT_MASK}\n${PARTNER_EXPORT_MASK}\nThanks, Jane`);
  });

  it('keeps the host of a link only when it has a dot', () => {
    expect(maskSecretLikeText(`https://Rk9mWv3xQpLz7NcB/${SECRET}`)).toBe(PARTNER_EXPORT_MASK);
    expect(maskSecretLikeText(`https://Rk9mWv3xQpLz7NcB./${SECRET}`)).toBe(PARTNER_EXPORT_MASK);
    expect(maskSecretLikeText(`https://tickets.example.com:8443/${SECRET}`)).toBe(`https://tickets.example.com:8443/${PARTNER_EXPORT_MASK}`);
    for (const field of ['description', 'content']) {
      const result = run({ [field]: `See https://Rk9mWv3xQpLz7NcB/${SECRET} please` });
      expect(result.safe && result.definition).toMatchObject({ [field]: `See ${PARTNER_EXPORT_MASK} please` });
    }
  });

  it('keeps a host only when every part of it reads like a word', () => {
    for (const host of ['Rk9mWv3xQpLz7NcB.Rk9m', 'rk9mwv3xqplz7ncb.example.com', 'q9Zk.com', 'mail.Rk9mWv3x-example.com']) {
      expect(maskSecretLikeText(`https://${host}/${SECRET}`), host).toBe(PARTNER_EXPORT_MASK);
    }
    for (const host of ['tickets.example.com', 'nam02.safelinks.protection.outlook.com', 'u1234567.ct.sendgrid.net', 's3.eu-west-1.amazonaws.com']) {
      expect(maskSecretLikeText(`https://${host}/${SECRET}`), host).toBe(`https://${host}/${PARTNER_EXPORT_MASK}`);
    }
  });

  const PIECES = ['Rk9mWv3xQpLz7NcB', '4dF8hJ2kS6gY1uE5', 'vDyZmEiVRVhoAeFw'];
  it.each([
    ['dashes', (piece: string) => `- ${piece}`],
    ['stars', (piece: string) => `* ${piece}`],
    ['numbers', (piece: string, index: number) => `${index + 2}. ${piece}`],
    ['table bars', (piece: string) => `| ${piece} |`],
    ['quoted dashes', (piece: string) => `> - ${piece}`],
    ['a remark behind', (piece: string) => `${piece} (continued)`],
    ['words around it', (piece: string) => `- and then ${piece} on this line`],
    ['a label', (piece: string, index: number) => `part ${index + 2}: ${piece}`],
  ])('masks the pieces of a wrapped key in marked lines: %s', (_name, mark) => {
    const marked = PIECES.map(mark);
    for (const text of [
      `Key:\n${[mark(FULL, -1), ...marked].join('\n')}\nThe server is down`,
      `Key:\n${[...marked, mark(FULL, 3)].join('\r\n')}\r\nThe server is down`,
      `Key:\n${[marked[0], mark(FULL, 3), ...marked.slice(1)].join('\n')}\nThe server is down`,
    ]) {
      const masked = maskSecretLikeText(text);
      for (const piece of [FULL, ...PIECES]) expect(masked).not.toContain(piece);
      expect(masked).toMatch(/The server is down$/u);
    }
  });

  it('masks short pieces in a list below a masked link', () => {
    const masked = maskSecretLikeText(`${REWRITTEN}\n${PIECES.map((piece) => `- ${piece}`).join('\n')}\nThanks, Jane`);
    for (const piece of PIECES) expect(masked).not.toContain(piece);
    expect(masked).toMatch(/Thanks, Jane$/u);
  });

  it('puts one mask for a list of pieces', () => {
    expect(maskSecretLikeText(`Key:\n- ${FULL}\n- ${PIECES[0]}\n\n- ${PIECES[1]}\n\nThanks, Jane`))
      .toBe(`${PARTNER_EXPORT_MASK}\n\nThanks, Jane`);
  });

  it('keeps the text around a link', () => {
    const link = `https://nam02.safelinks.protection.outlook.com/${PARTNER_EXPORT_MASK}`;
    expect(maskSecretLikeText(`Serial 5CG1234XYZ is offline\nSee ${REWRITTEN}\nCall Jane (room 4B12) today`))
      .toBe(`Serial 5CG1234XYZ is offline\nSee ${link}\nCall Jane (room 4B12) today`);
    expect(maskSecretLikeText(`${SECRET}\n---\nJane`)).toBe(`${PARTNER_EXPORT_MASK}\n---\nJane`);
  });

  it('withholds a record whose masked text is too long for the response', () => {
    // Every short quoted line grows to the length of the mask.
    const grows = `${SECRET}\n${'"x"\n'.repeat(900)}`;
    const text = grows + 'word '.repeat(Math.floor((12_000 - grows.length) / 5));
    expect(text.length).toBeLessThanOrEqual(12_000);
    expect(maskSecretLikeText(text).length).toBeGreaterThan(12_000);
    for (const field of ['description', 'content']) {
      const result = run({ [field]: text });
      expect(result.safe).toBe(false);
      if (!result.safe) expect(result.blocked.fieldPaths).toEqual([field]);
    }
  });

  it('stops at the first line that is not a single run', () => {
    expect(maskSecretLikeText(`Hello Jane\nTicket-12345\n${SECRET}\nPC-0042\nServer01 is down\nRegards`))
      .toBe(`Hello Jane\n${PARTNER_EXPORT_MASK}\nServer01 is down\nRegards`);
    expect(maskSecretLikeText(`The server is down\n${SECRET}\n\nThanks\nJane`)).toBe(`The server is down\n${PARTNER_EXPORT_MASK}\n\nThanks\nJane`);
    expect(maskSecretLikeText(`Hello\nThe key is ${SECRET} for now.\nRegards`)).toBe(`Hello\nThe key is ${PARTNER_EXPORT_MASK} for now.\nRegards`);
  });

  it('keeps the text around a link in HTML', () => {
    expect(maskSecretLikeText(`<a href="${REWRITTEN}">Open invoice</a>`))
      .toBe(`<a href="https://nam02.safelinks.protection.outlook.com/${PARTNER_EXPORT_MASK}">Open invoice</a>`);
  });

  it('does not mask a text over the size limit: such a record stays withheld', () => {
    const long = `${REWRITTEN} `.repeat(80);
    expect(maskSecretLikeText(long)).toBe(long);
    expect(run({ description: long }).safe).toBe(false);
  });

  it('stays linear at the maximum size', () => {
    const started = performance.now();
    for (const text of ['a'.repeat(12_288), `${'x\n'.repeat(6_000)}`, `${SECRET}\n1`.repeat(280), `${SECRET}\n${'x\n'.repeat(6_000)}`, `${'x\n'.repeat(6_000)}${SECRET}`, 'http://a'.repeat(1_500), `${SECRET}${'a'.repeat(12_000)}! x`, `${SECRET} ${'a'.repeat(12_000)}! ${SECRET}`]) maskSecretLikeText(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
