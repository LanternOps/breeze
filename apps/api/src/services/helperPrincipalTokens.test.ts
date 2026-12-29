import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// A recording stand-in for the ambient Drizzle handle: every builder chain is
// captured so the test can compile the real WHERE/SET clauses to SQL text.
type Call = { op: 'select' | 'insert' | 'update'; table?: unknown; values?: Record<string, unknown>; set?: Record<string, unknown>; where?: SQL; join?: SQL };
const calls: Call[] = [];
let selectRows: unknown[] = [];
let updateRows: unknown[] = [];

vi.mock('../db', () => {
  const db = {
    select: () => {
      const call: Call = { op: 'select' };
      calls.push(call);
      const chain = {
        from: (table: unknown) => { call.table = table; return chain; },
        innerJoin: (_t: unknown, on: SQL) => { call.join = on; return chain; },
        where: (w: SQL) => { call.where = w; return chain; },
        limit: async () => selectRows,
      };
      return chain;
    },
    insert: (table: unknown) => {
      const call: Call = { op: 'insert', table };
      calls.push(call);
      return {
        values: (v: Record<string, unknown>) => {
          call.values = v;
          return { returning: async () => [{ id: 'new-issuance', expiresAt: v.expiresAt }] };
        },
      };
    },
    update: (table: unknown) => {
      const call: Call = { op: 'update', table };
      calls.push(call);
      const chain = {
        set: (s: Record<string, unknown>) => { call.set = s; return chain; },
        where: (w: SQL) => { call.where = w; return chain; },
        returning: async () => updateRows,
      };
      return chain;
    },
  };
  return { db };
});

import {
  PRINCIPAL_TOKEN_PREFIX,
  PRINCIPAL_TOKEN_TTL_MS,
  hashPrincipalToken,
  isPrincipalToken,
  lookupLivePrincipalToken,
  mintPrincipalToken,
  principalKeyMatchesKind,
  revokePrincipalTokens,
} from './helperPrincipalTokens';
import { helperPrincipalTokens } from '../db/schema';

const dialect = new PgDialect();
const sqlText = (s: SQL | undefined) => (s ? dialect.sqlToQuery(s) : { sql: '', params: [] as unknown[] });

const DEVICE = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

const mintInput = {
  deviceId: DEVICE,
  orgId: ORG,
  agentId: 'agent-1',
  ownershipEpoch: 3,
  principalKey: 'win:S-1-5-21-1-2-3-1001',
  principalKind: 'windows_sid' as const,
  displayUsername: 'alice',
  winSessionId: 2,
};

beforeEach(() => {
  calls.length = 0;
  selectRows = [];
  updateRows = [];
});

describe('helperPrincipalTokens', () => {
  it('mint returns a brz_p_ token and stores only its sha256', async () => {
    const before = Date.now();
    const minted = await mintPrincipalToken(mintInput);
    expect(minted.token.startsWith(PRINCIPAL_TOKEN_PREFIX)).toBe(true);
    expect(minted.token).toMatch(/^brz_p_[0-9a-f]{64}$/);
    expect(minted.id).toBe('new-issuance');

    const insert = calls.find((c) => c.op === 'insert')!;
    expect(insert.table).toBe(helperPrincipalTokens);
    expect(insert.values!.tokenHash).toBe(createHash('sha256').update(minted.token).digest('hex'));
    expect(JSON.stringify(insert.values)).not.toContain(minted.token);
    expect(insert.values).toMatchObject({
      deviceId: DEVICE, orgId: ORG, agentId: 'agent-1', ownershipEpoch: 3,
      principalKey: mintInput.principalKey, principalKind: 'windows_sid', displayUsername: 'alice', winSessionId: 2,
    });
    const ttl = (insert.values!.expiresAt as Date).getTime() - (insert.values!.issuedAt as Date).getTime();
    expect(ttl).toBe(PRINCIPAL_TOKEN_TTL_MS);
    expect((insert.values!.issuedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('mint revokes the earlier live token for the same key, before the insert', async () => {
    await mintPrincipalToken(mintInput);
    const updateIdx = calls.findIndex((c) => c.op === 'update');
    const insertIdx = calls.findIndex((c) => c.op === 'insert');
    expect(updateIdx).toBeGreaterThanOrEqual(0);
    expect(updateIdx).toBeLessThan(insertIdx);
    const { sql, params } = sqlText(calls[updateIdx]!.where);
    expect(sql).toContain('"helper_principal_tokens"."device_id" = $');
    expect(sql).toContain('"helper_principal_tokens"."principal_key" = $');
    expect(sql).toContain('"helper_principal_tokens"."revoked_at" is null');
    expect(params).toEqual(expect.arrayContaining([DEVICE, mintInput.principalKey]));
    expect(calls[updateIdx]!.set).toMatchObject({ revokeReason: 'rotated' });
  });

  it('mint refuses a key that does not match its kind', async () => {
    await expect(mintPrincipalToken({ ...mintInput, principalKey: 'mac:ABC' })).rejects.toThrow(/does not match/);
    expect(calls).toHaveLength(0);
  });

  it('revoke by issuance id leaves the replacement live (targets that row only)', async () => {
    updateRows = [{ id: 'old' }];
    const n = await revokePrincipalTokens(DEVICE, { issuanceId: 'old', reason: 'session_ended' });
    expect(n).toBe(1);
    const { sql, params } = sqlText(calls[0]!.where);
    expect(sql).toContain('"helper_principal_tokens"."id" = $');
    expect(sql).toContain('"helper_principal_tokens"."device_id" = $');
    expect(sql).toContain('"helper_principal_tokens"."revoked_at" is null');
    expect(params).toEqual(expect.arrayContaining(['old', DEVICE]));
    expect(calls[0]!.set).toMatchObject({ revokeReason: 'session_ended' });
  });

  it('revoke without an issuance id or key revokes every live token for the device', async () => {
    updateRows = [{ id: 'a' }, { id: 'b' }];
    expect(await revokePrincipalTokens(DEVICE, { reason: 'reenrolled' })).toBe(2);
    const { sql } = sqlText(calls[0]!.where);
    expect(sql).not.toContain('"helper_principal_tokens"."id" =');
    expect(sql).not.toContain('"principal_key" =');
  });

  it('lookup returns null after expiry, revoke, a new agent id, a new ownership epoch or an org change', async () => {
    selectRows = [];
    expect(await lookupLivePrincipalToken('a'.repeat(64))).toBeNull();
    const call = calls[0]!;
    const where = sqlText(call.where).sql;
    const join = sqlText(call.join).sql;
    const all = `${join} ${where}`;
    expect(all).toContain('"helper_principal_tokens"."token_hash" = $');
    expect(all).toContain('"helper_principal_tokens"."revoked_at" is null');
    expect(all).toMatch(/"helper_principal_tokens"\."expires_at" > now\(\)/);
    expect(all).toContain('"helper_principal_tokens"."agent_id" = "devices"."agent_id"');
    expect(all).toContain('"helper_principal_tokens"."ownership_epoch" = "devices"."ownership_epoch"');
    expect(all).toContain('"helper_principal_tokens"."org_id" = "devices"."org_id"');
    expect(all).toContain('"helper_principal_tokens"."device_id" = "devices"."id"');
  });

  it('lookup returns the live row', async () => {
    const row = { id: 'i', deviceId: DEVICE, orgId: ORG, principalKey: 'win:S-1', principalKind: 'windows_sid', displayUsername: null, winSessionId: null, expiresAt: new Date() };
    selectRows = [row];
    expect(await lookupLivePrincipalToken('b'.repeat(64))).toEqual(row);
  });

  it('recognises and hashes principal tokens', () => {
    expect(isPrincipalToken('brz_p_abc')).toBe(true);
    expect(isPrincipalToken('brz_abc')).toBe(false);
    expect(hashPrincipalToken('x')).toBe(createHash('sha256').update('x').digest('hex'));
  });

  it('matches owner keys to their kinds', () => {
    expect(principalKeyMatchesKind('win:S-1-5', 'windows_sid')).toBe(true);
    expect(principalKeyMatchesKind('mac:259082AA-88A4-436B-A54C-FAB0CF575424', 'macos_guid')).toBe(true);
    expect(principalKeyMatchesKind('lin:1000:259082aa-88a4-436b-a54c-fab0cf575424', 'linux_uid')).toBe(true);
    expect(principalKeyMatchesKind('lin:1000', 'linux_uid')).toBe(false);
    expect(principalKeyMatchesKind('lin:1000:', 'linux_uid')).toBe(false);
    expect(principalKeyMatchesKind('mac:alice', 'macos_guid')).toBe(false);
    expect(principalKeyMatchesKind('win:alice', 'windows_sid')).toBe(false);
    expect(principalKeyMatchesKind('win:', 'windows_sid')).toBe(false);
    expect(principalKeyMatchesKind('lin:1000', 'windows_sid')).toBe(false);
    expect(principalKeyMatchesKind('WIN:S-1', 'windows_sid')).toBe(false);
  });
});
