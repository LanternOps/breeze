import { afterEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { SUPPORTED_LOCALES } from '@breeze/shared';
import { approvalToolName } from './approvalToolName';
import type { PendingApproval } from './approvalGrouping';

const nameOf = (actionToolName: string, action: string | null) =>
  approvalToolName(i18n.t, i18n, {
    tool: action ? `${actionToolName}:${action}` : actionToolName,
    members: [{ actionToolName, action } as PendingApproval],
  });

describe('approvalToolName', () => {
  afterEach(() => i18n.changeLanguage('en'));

  it('says the tool and its operation in words', () => {
    expect(nameOf('manage_patches', 'install')).toBe('Manage patches: Install a patch');
    expect(nameOf('manage_patches', null)).toBe('Manage patches');
  });

  it('gives a tool that has no name of its own its words, and never its key', () => {
    expect(nameOf('reset_sso_login', 'force_now')).toBe('Reset SSO Login: Force now');
  });

  it.each(SUPPORTED_LOCALES)('has no key of a tool in %s', async (locale) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    expect(nameOf('manage_patches', 'install')).not.toMatch(/_|patches:install/);
    if (locale === 'de-DE') expect(nameOf('manage_patches', 'install')).toBe('Patches verwalten: Einen Patch installieren');
  });
});
