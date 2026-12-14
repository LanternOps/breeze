import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const executed = vi.hoisted(() => [] as unknown[]);
const counts = vi.hoisted(() => ({ tokens: 0, keys: 0 }));

vi.mock('../db', () => ({
  db: {
    execute: vi.fn(async (statement: unknown) => {
      executed.push(statement);
      const n = executed.length;
      // 1: lock, 2: tokens, 3: keys
      const count = n === 2 ? counts.tokens : n === 3 ? counts.keys : 0;
      return Object.assign([], { count });
    }),
  },
}));

import { expireEnrollmentCredentialsForOrgIds, lockEnrollmentCredentialsForOrgIds } from './enrollmentCredentialExpiry';

const dialect = new PgDialect();
const text = (i: number) => dialect.sqlToQuery(executed[i] as SQL).sql.replace(/\s+/g, ' ');

describe('expireEnrollmentCredentialsForOrgIds', () => {
  beforeEach(() => {
    executed.length = 0;
    counts.tokens = 0;
    counts.keys = 0;
  });

  it('does nothing for no orgs', async () => {
    expect(await expireEnrollmentCredentialsForOrgIds([])).toEqual({ enrollmentKeysExpired: 0, installerTokensExpired: 0 });
    expect(executed).toHaveLength(0);
  });

  it('locks the keys, then expires the tokens, then the keys', async () => {
    counts.tokens = 2;
    counts.keys = 3;
    const result = await expireEnrollmentCredentialsForOrgIds(['org-1', 'org-2']);

    expect(executed).toHaveLength(3);
    // 1. The same parent-key row lock an installer redemption contends on
    //    (it holds FOR SHARE), taken before any write, in id order, covering
    //    the parents of the orgs' live tokens even when the parent is expired.
    expect(text(0)).toMatch(/^ SELECT ek\.id FROM enrollment_keys ek/);
    expect(text(0)).toMatch(/parent_enrollment_key_id FROM installer_bootstrap_tokens/);
    expect(text(0)).toMatch(/ORDER BY ek\.id FOR NO KEY UPDATE OF ek/);
    // 2. Tokens before keys; every unexpired token, exhausted ones included.
    expect(text(1)).toMatch(/^ UPDATE installer_bootstrap_tokens SET expires_at = GREATEST\(now\(\), created_at \+ interval '1 millisecond'\)/);
    expect(text(1)).toMatch(/AND expires_at > now\(\)$/);
    expect(text(1)).not.toMatch(/consumed_count/);
    // 3. Keys last, in UTC, never against the API clock.
    expect(text(2)).toMatch(/^ UPDATE enrollment_keys SET expires_at = \(now\(\) AT TIME ZONE 'UTC'\)/);

    for (const i of [0, 1, 2]) {
      expect(dialect.sqlToQuery(executed[i] as SQL).params).toEqual(expect.arrayContaining(['org-1', 'org-2']));
    }
    expect(result).toEqual({ enrollmentKeysExpired: 3, installerTokensExpired: 2 });
  });
});

describe('lockEnrollmentCredentialsForOrgIds', () => {
  beforeEach(() => {
    executed.length = 0;
  });

  it('runs exactly the lock step of the expiry, and nothing else', async () => {
    await expireEnrollmentCredentialsForOrgIds(['org-1', 'org-2']);
    const expiryLock = dialect.sqlToQuery(executed[0] as SQL);
    executed.length = 0;

    await lockEnrollmentCredentialsForOrgIds(['org-1', 'org-2']);
    expect(executed).toHaveLength(1);
    const lock = dialect.sqlToQuery(executed[0] as SQL);
    expect(lock.sql).toBe(expiryLock.sql);
    expect(lock.params).toEqual(expiryLock.params);
  });

  it('does nothing for no orgs', async () => {
    await lockEnrollmentCredentialsForOrgIds([]);
    expect(executed).toHaveLength(0);
  });
});
