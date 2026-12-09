import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ORG_USERS } from './orgUsers';

// #13687 — the sign-ins .breeze-stack.json hands the QA runner must be the
// accounts seed-fixtures.sql creates, with a hash that matches the password.
const sql = readFileSync(new URL('../../../e2e-tests/seed-fixtures.sql', import.meta.url), 'utf8');
const argon2 = createRequire(new URL('../../../apps/api/package.json', import.meta.url))('argon2') as {
  verify(hash: string, password: string): Promise<boolean>;
};

describe('seeded organization users (#13687)', () => {
  it.each(Object.values(ORG_USERS))('seeds $email as $role with the descriptor password', async (user) => {
    expect(sql).toContain(`('${user.email}', '${user.name}', '${user.role}')`);
    const hash = /'(\$argon2id\$[^']+)'/.exec(sql.slice(sql.indexOf('v_org_user_hash')))?.[1];
    expect(hash).toBeTruthy();
    expect(await argon2.verify(hash!, user.password)).toBe(true);
  });
});
