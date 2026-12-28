import { describe, expect, it } from 'vitest';

import { greetingName } from './osAccount';

describe('greetingName', () => {
  it('prefers the first name from the real name', () => {
    expect(greetingName({ username: 'dlopez', realName: 'Dana Lopez', firstName: 'Dana' })).toBe('Dana');
  });

  it('falls back to the username only when there is no real name', () => {
    expect(greetingName({ username: 'dlopez', realName: null, firstName: null })).toBe('dlopez');
  });

  it('is null when nothing is known', () => {
    expect(greetingName({ username: '', realName: null, firstName: null })).toBeNull();
  });
});
