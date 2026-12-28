import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import de from '@/locales/de-DE/settings.json';
import en from '@/locales/en/settings.json';
import es from '@/locales/es-419/settings.json';
import frCA from '@/locales/fr-CA/settings.json';
import frFR from '@/locales/fr-FR/settings.json';
import it_ from '@/locales/it-IT/settings.json';
import pt from '@/locales/pt-BR/settings.json';
import tr from '@/locales/tr-TR/settings.json';
import { MOVE_REFUSALS, moveToOrgFriendly, moveToOrgRequestBody, useCanMoveToOrg } from './moveToOrg';

const state = vi.hoisted(() => ({ full: true as boolean | undefined, granted: new Set<string>() }));
vi.mock('@/lib/fullPartnerAccess', () => ({ useFullPartnerAccess: () => state.full }));
vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => state.granted.has(`${r}:${a}`) }),
}));

describe('useCanMoveToOrg', () => {
  const canMove = () => renderHook(() => useCanMoveToOrg()).result.current;
  beforeEach(() => {
    state.full = true;
    state.granted = new Set(['users:invite', 'users:delete']);
  });

  it('is true with access to every organization and both permissions', () => {
    expect(canMove()).toBe(true);
  });

  it.each(['users:invite', 'users:delete'])('is false without %s', (grant) => {
    state.granted.delete(grant);
    expect(canMove()).toBe(false);
  });

  it.each([false, undefined])('is false when full partner access is %s', (full) => {
    state.full = full;
    expect(canMove()).toBe(false);
  });
});

describe('moveToOrgRequestBody', () => {
  const resource = { userId: 'u', orgId: 'o', roleId: 'r', siteIds: ['s'] };

  it('sends what the grant is bound to, without the person, who is in the path', () => {
    expect(moveToOrgRequestBody(resource, 'grant')).toEqual({ orgId: 'o', roleId: 'r', siteIds: ['s'], stepUpGrant: 'grant' });
  });

  it('leaves out the sites for every site, and the grant while there is none', () => {
    expect(moveToOrgRequestBody({ ...resource, siteIds: null })).toEqual({ orgId: 'o', roleId: 'r' });
  });
});

describe('the refusals', () => {
  const moveCodes = Object.keys(ERROR_CODES).filter((code) => code.startsWith('USER_MOVE_'));

  it('cover every move code the API can send', () => {
    expect(moveCodes.length).toBeGreaterThan(0);
    expect(Object.keys(MOVE_REFUSALS)).toEqual(expect.arrayContaining(moveCodes));
  });

  it.each([['en', en], ['de-DE', de], ['es-419', es], ['fr-CA', frCA], ['fr-FR', frFR], ['it-IT', it_], ['pt-BR', pt], ['tr-TR', tr]])(
    'have a text of their own each in %s',
    (_locale, messages) => {
      const texts = Object.values(MOVE_REFUSALS).map((key) => messages.moveUserToOrg.refusals[key]);
      expect(texts.every(Boolean)).toBe(true);
      expect(new Set(texts).size).toBe(texts.length);
    },
  );

  const friendly = moveToOrgFriendly(i18n.getFixedT('en') as never);

  it('go by the code', () => {
    for (const [code, key] of Object.entries(MOVE_REFUSALS)) {
      expect(friendly(code, 'raw'), code).toBe(en.moveUserToOrg.refusals[key]);
    }
  });

  it('read the gates ahead of the route as the member routes do', () => {
    expect(friendly('MFA_REQUIRED', 'raw')).toMatch(/multi-factor authentication/);
    expect(friendly('X', 'raw', { error: 'Full partner organization access required' })).toMatch(/access to all organizations/);
  });

  it('leave anything else to runAction', () => {
    expect(friendly('toString', 'raw')).toBeUndefined();
    expect(friendly('SOMETHING_NEW', 'raw')).toBeUndefined();
  });
});
