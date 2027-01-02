import { describe, expect, it } from 'vitest';
import { passwordRule } from './passwordRule';

const message = (password: string) => passwordRule.safeParse(password).error?.issues[0]?.message;
const ofLength = (length: number) => `Aa1${'x'.repeat(length - 3)}`;

describe('passwordRule', () => {
  it.each([
    ['7 characters', ofLength(7), 'Password must be at least 8 characters'],
    ['8 characters', ofLength(8), undefined],
    ['128 characters', ofLength(128), undefined],
    ['129 characters', ofLength(129), 'Password must be at most 128 characters'],
    ['no uppercase letter', 'password123', 'Password must contain at least one uppercase letter'],
    ['no lowercase letter', 'PASSWORD123', 'Password must contain at least one lowercase letter'],
    ['no number', 'PasswordOnly', 'Password must contain at least one number'],
  ])('%s', (_name, password, expected) => expect(message(password)).toBe(expected));
});
