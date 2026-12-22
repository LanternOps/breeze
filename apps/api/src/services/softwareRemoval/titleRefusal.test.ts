import { describe, expect, it } from 'vitest';
import { keepRemovingTitleRefusal } from '../softwareKeepRemoving';
import { removalTitleRefusal } from './titleRefusal';

describe('removalTitleRefusal', () => {
  it.each([
    ['Breeze Agent', 'protected', 'SOFTWARE_REMOVAL_PROTECTED_TITLE'],
    [' breeze agent (Self-Hosted) ', 'protected', 'SOFTWARE_REMOVAL_PROTECTED_TITLE'],
    ['Breeze Assist', 'protected', 'SOFTWARE_REMOVAL_PROTECTED_TITLE'],
    ['Breeze Helper', 'protected', 'SOFTWARE_REMOVAL_PROTECTED_TITLE'],
    ['Tool *', 'wildcard', 'KEEP_REMOVING_WILDCARD'],
    ['Breeze Agent Toolkit', null, undefined],
    ['Browser', null, undefined],
  ])('says for %j what keep removing refuses', (name, expected, code) => {
    expect(removalTitleRefusal(name)).toBe(expected);
    expect(keepRemovingTitleRefusal([{ name, vendor: null }])?.body.code).toBe(code);
  });
});
