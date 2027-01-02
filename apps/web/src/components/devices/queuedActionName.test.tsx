import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import { COMMAND_OFFLINE_POLICY_REGISTRY } from '../../../../api/src/services/commandOfflinePolicy';
import { useQueuedActionName } from './queuedActionName';

const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'];
const names = (locale: string): Record<string, string> =>
  JSON.parse(readFileSync(resolve(__dirname, `../../locales/${locale}/admin.json`), 'utf8')).audit.commands;

/** Every type that the server lets wait for an offline device. */
const WAITING = Object.entries(COMMAND_OFFLINE_POLICY_REGISTRY).filter(([, ttl]) => ttl !== 'live').map(([type]) => type).sort();

/** Inner steps of the product, without a name: the row shows the words of the type. A new type gets one in `admin:audit.commands`. */
const WITHOUT_A_NAME = ['oem_update_release', 'pam_reconcile_v2', 'pam_request_notify'];

describe('the name of a queued action', () => {
  afterEach(async () => { await applyLocale('en'); });

  it('is there for every type that can wait, but for the ones listed here', () => {
    expect(WAITING.length).toBeGreaterThan(55);
    for (const locale of LOCALES) {
      const known = names(locale);
      expect(WAITING.filter((type) => !known[type]), locale).toEqual(WITHOUT_A_NAME);
    }
  });

  it('is the one of the Activity tab without "Queued command", in the language of the person', async () => {
    const english = renderHook(() => useQueuedActionName()).result.current;
    expect(english('backup_verify')).toBe('Verify backup');
    expect(english('software_install')).toBe('Install software');
    expect(english('script')).toBe('Run script');
    await applyLocale('de-DE');
    const german = renderHook(() => useQueuedActionName()).result.current;
    expect(german('backup_verify')).toBe('Backup prüfen');
    expect(german('reboot')).toBe('Neustart');
  });

  it('is built from the type when there is none', () => {
    const { current } = renderHook(() => useQueuedActionName()).result;
    expect(current('some_new_thing')).toBe('Some new thing');
  });
});
