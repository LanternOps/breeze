import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import { COMMAND_OFFLINE_POLICY_REGISTRY } from '../../../../api/src/services/commandOfflinePolicy';
import { useQueuedActionName } from './queuedActionName';

const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'];
const names = (locale: string): Record<string, string> =>
  JSON.parse(readFileSync(resolve(__dirname, `../../locales/${locale}/admin.json`), 'utf8')).audit.actions;

/** Every type that the server lets wait for an offline device. */
const WAITING = Object.entries(COMMAND_OFFLINE_POLICY_REGISTRY).filter(([, ttl]) => ttl !== 'live').map(([type]) => type).sort();

/**
 * The types without a name: the row then shows the built words. A new type goes
 * into the audit words (`admin:audit.actions`, `agent.command.<type>`), in all
 * languages. The English words must be the ones that `formatAuditAction` builds
 * (src/lib/auditFormat.ts), and for these it builds poor ones, such as "Time resync".
 */
const WITHOUT_A_NAME = [
  'agent_rollback_v1',
  'encryption_collect_keys',
  'encryption_rotate_key',
  'oem_update_release',
  'pam_reconcile_v2',
  'pam_request_notify',
  'security_collect_status',
  'system_cleanup_list',
  'system_cleanup_run',
  'system_state_collect',
  'time_apply_policy',
  'time_resync',
  'time_set_timezone',
  'update',
];

describe('the name of a queued action', () => {
  afterEach(async () => { await applyLocale('en'); });

  it('is there for every type that can wait, but for the ones listed here', () => {
    expect(WAITING.length).toBeGreaterThan(55);
    for (const locale of LOCALES) {
      const known = names(locale);
      expect(WAITING.filter((type) => !known[`agent.command.${type}`]), locale).toEqual(WITHOUT_A_NAME);
    }
  });

  it('starts like "Queued command: …" in every language, so that the name can be taken out of it', () => {
    for (const locale of LOCALES) {
      const known = names(locale);
      const start = known['agent.command.*']!.replace('{command}', '');
      const codes = Object.keys(known).filter((code) => /^agent\.command\.[a-z0-9_]+$/.test(code));
      expect(codes.filter((code) => !known[code]!.startsWith(start) || known[code] === start), locale).toEqual([]);
    }
  });

  it('is the one of the Activity tab without "Queued command", in the language of the person', async () => {
    const english = renderHook(() => useQueuedActionName()).result.current;
    expect(english('backup_verify')).toBe('Verify backup');
    expect(english('software_install')).toBe('Install software');
    expect(english('script')).toBe('Run script');
    await applyLocale('de-DE');
    const german = renderHook(() => useQueuedActionName()).result.current;
    expect(german('backup_verify')).toBe('Sicherung überprüfen');
    expect(german('reboot')).toBe('Neustart');
  });

  it('is built from the type when there is none', () => {
    const { current } = renderHook(() => useQueuedActionName()).result;
    expect(current('some_new_thing')).toBe('Some new thing');
  });
});
