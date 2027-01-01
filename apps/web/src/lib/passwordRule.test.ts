import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { PASSWORD_RULES, meetsPasswordRule } from './passwordRule';

/**
 * The server's own rule. Its module loads a native hashing library, so the one
 * function is taken out of the source and run.
 */
function serverRule(): (password: string) => { valid: boolean; errors: string[] } {
  const source = readFileSync(resolve(__dirname, '../../../api/src/services/password.ts'), 'utf8');
  const found = source.match(/export (function isPasswordStrong\([\s\S]*?\n\})/);
  expect(found, 'isPasswordStrong in the API').not.toBeNull();
  return new Function(`${ts.transpile(found![1]!)}; return isPasswordStrong;`)();
}

const EXAMPLES = [
  '', 'a', 'A', '1', '!',
  'password1!', 'Password1', 'PASSWORD1', 'Password', 'password1', '12345678', 'Passwor1', 'Passwo1',
  'Pass word 1', 'Ünïcode1x', 'ÜBERGROSS1x', 'übergross1X', 'Пароль123', 'Password١', 'Aa1👍👍👍', 'Aa1👍👍',
  `Aa1${'x'.repeat(124)}`, `Aa1${'x'.repeat(125)}`, `Aa1${'x'.repeat(126)}`,
];

describe('the password rule of the web app', () => {
  it('takes and refuses the same passwords as the server', () => {
    const server = serverRule();
    for (const password of EXAMPLES) {
      expect(meetsPasswordRule(password), JSON.stringify(password)).toBe(server(password).valid);
    }
    // Both answers are among the examples.
    expect(new Set(EXAMPLES.map(meetsPasswordRule)).size).toBe(2);
  });

  it('leaves open exactly the points that the server names', () => {
    const server = serverRule();
    const reason: Record<string, RegExp> = {
      length: /characters/, lowercase: /lowercase/, uppercase: /uppercase/, number: /number/,
    };
    expect(PASSWORD_RULES.map((rule) => rule.key)).toEqual(Object.keys(reason));
    for (const password of EXAMPLES) {
      const { errors } = server(password);
      for (const rule of PASSWORD_RULES) {
        expect(rule.test(password), `${rule.key} of ${JSON.stringify(password)}`)
          .toBe(!errors.some((error) => reason[rule.key]!.test(error)));
      }
      // A point that the server adds later has no line in the list.
      expect(errors.every((error) => Object.values(reason).some((known) => known.test(error)))).toBe(true);
    }
  });
});
