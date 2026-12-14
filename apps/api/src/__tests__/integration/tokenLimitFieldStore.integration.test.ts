/**
 * The persisted token-limit field (#13800) against real Postgres: the write is
 * scoped to one connection, model and CURRENT config_version, the read ignores
 * a value from an older one, both run under forced RLS in the system context,
 * and the offering's updated_at is untouched.
 */
import './setup';
import { afterAll, describe, expect, it } from 'vitest';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  readTokenLimitField,
  recordTokenLimitField,
  settledTokenLimitFieldWrites,
  writeTokenLimitField,
} from '../../services/aiModels/tokenLimitFieldStore';
import { createOrganization, createPartner } from './db-utils';
import { closeRegistryFixtures, fixtureSql as adminSql, seedByokConnection, seedOffering } from './aiModelRegistryFixtures';

const RUN = !!process.env.DATABASE_URL;
afterAll(closeRegistryFixtures);

async function seed(configVersion = 4) {
  const partner = await createPartner();
  const connectionId = await seedByokConnection(partner.id);
  await adminSql`UPDATE partner_ai_connections SET config_version = ${configVersion} WHERE id = ${connectionId}`;
  const offeringId = await seedOffering({ partnerId: partner.id, connectionId, modelId: 'qwen', source: 'discovered' });
  return { partnerId: partner.id, connectionId, offeringId, key: { connectionId, configVersion, model: 'qwen' } };
}

const rowOf = async (id: string) => {
  const [row] = await adminSql`
    SELECT token_limit_field, token_limit_field_config_version, updated_at FROM partner_ai_models WHERE id = ${id}`;
  return row!;
};

describe.skipIf(!RUN)('token limit field store (#13800)', () => {
  it('a recorded field is read back by any process, without touching updated_at', async () => {
    const s = await seed();
    const before = await rowOf(s.offeringId);
    expect(await readTokenLimitField(s.key)).toBeNull();
    recordTokenLimitField(s.key, 'max_completion_tokens', () => {});
    await settledTokenLimitFieldWrites();
    expect(await readTokenLimitField(s.key)).toBe('max_completion_tokens');
    const after = await rowOf(s.offeringId);
    expect(after.token_limit_field_config_version).toBe(4);
    expect(new Date(after.updated_at as Date).toISOString()).toBe(new Date(before.updated_at as Date).toISOString());
  });

  it('writes under the system scope even when called inside an org request context', async () => {
    const s = await seed();
    const org = await createOrganization({ partnerId: s.partnerId });
    await withDbAccessContext(
      { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: null },
      async () => {
        recordTokenLimitField(s.key, 'max_completion_tokens', () => {});
        await settledTokenLimitFieldWrites();
        expect(await readTokenLimitField(s.key)).toBe('max_completion_tokens');
      },
    );
    expect((await rowOf(s.offeringId)).token_limit_field).toBe('max_completion_tokens');
  });

  it('is isolated by model and by connection', async () => {
    const s = await seed();
    const otherModel = await seedOffering({ partnerId: s.partnerId, connectionId: s.connectionId, modelId: 'mistral', source: 'discovered' });
    const elsewhere = await seed();
    recordTokenLimitField(s.key, 'max_completion_tokens', () => {});
    await settledTokenLimitFieldWrites();
    expect(await readTokenLimitField({ ...s.key, model: 'mistral' })).toBeNull();
    expect(await readTokenLimitField(elsewhere.key)).toBeNull();
    expect((await rowOf(otherModel)).token_limit_field).toBeNull();
    expect((await rowOf(elsewhere.offeringId)).token_limit_field).toBeNull();
  });

  it('a config_version bump retires the value, and a stale writer matches zero rows', async () => {
    const s = await seed(4);
    recordTokenLimitField(s.key, 'max_completion_tokens', () => {});
    await settledTokenLimitFieldWrites();
    await adminSql`UPDATE partner_ai_connections SET config_version = 5 WHERE id = ${s.connectionId}`;
    expect(await readTokenLimitField({ ...s.key, configVersion: 5 })).toBeNull();
    expect(await readTokenLimitField(s.key)).toBeNull();
    expect(await withSystemDbAccessContext(() => writeTokenLimitField(s.key, 'max_tokens'))).toBe(false);
    expect((await rowOf(s.offeringId)).token_limit_field).toBe('max_completion_tokens');
  });

  it('the CHECK refuses an unknown field and a field without its version', async () => {
    const s = await seed();
    await expect(adminSql`UPDATE partner_ai_models SET token_limit_field = 'other', token_limit_field_config_version = 4 WHERE id = ${s.offeringId}`)
      .rejects.toThrow(/partner_ai_models_token_limit_field_chk/);
    await expect(adminSql`UPDATE partner_ai_models SET token_limit_field = 'max_tokens' WHERE id = ${s.offeringId}`)
      .rejects.toThrow(/partner_ai_models_token_limit_field_chk/);
  });
});
