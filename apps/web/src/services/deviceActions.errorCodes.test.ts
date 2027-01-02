import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { fetchWithAuth } from '@/stores/auth';
import { i18n, loadLocale } from '@/lib/i18n';
import german from '@/locales/de-DE/errors.json';
import * as actions from './deviceActions';

const { sendBulkCommand, sendDeviceCommand } = actions;

const CODES = ['BITLOCKER_CHOICE_MISPLACED', 'BITLOCKER_SUSPEND_DELAY', 'BITLOCKER_CHOICE_NOT_APPLICABLE'] as const;

const refuse = (body: unknown) =>
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify(body), { status: 400 }));

/** A refused restart in the language of the user: the code has a translation, the server's text is English. */
describe('a refused device command', () => {
  beforeEach(async () => {
    i18n.addResourceBundle('de-DE', 'errors', german, true, true);
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each(CODES)('says %s in the language of the user', async (code) => {
    refuse({ error: 'English text of the server', code });
    await expect(sendDeviceCommand('d1', 'reboot')).rejects.toThrow(german[code]);
    refuse({ error: 'English text of the server', code });
    await expect(sendBulkCommand(['d1'], 'reboot')).rejects.toThrow(german[code]);
  });

  it('keeps the text of the server for a code without a translation', async () => {
    refuse({ error: 'Something new', code: 'NOT_KNOWN_HERE' });
    await expect(sendDeviceCommand('d1', 'reboot')).rejects.toThrow('Something new');
  });
});

describe('a device action without a reason from the server, in another language', () => {
  // The language changes after the module was loaded, as on a page that is already drawn.
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const grant = { stepUpGrant: 'g' };
  it.each([
    ['sendDeviceCommand', () => actions.sendDeviceCommand('d1', 'reboot'), 'Der Gerätebefehl konnte nicht gesendet werden'],
    ['sendWakeCommand', () => actions.sendWakeCommand('d1'), 'Der Aufweckbefehl konnte nicht gesendet werden'],
    ['sendBulkCommand', () => actions.sendBulkCommand(['d1'], 'reboot'), 'Der Befehl konnte nicht an die Geräte gesendet werden'],
    ['executeScript', () => actions.executeScript('s1', ['d1']), 'Das Skript konnte nicht ausgeführt werden'],
    ['decommissionDevice', () => actions.decommissionDevice('d1', { uninstallAgent: false }), 'Das Gerät konnte nicht entfernt werden'],
    ['fetchRemovalConfig', () => actions.fetchRemovalConfig(), 'Die Einstellungen zum Entfernen konnten nicht geladen werden'],
    ['linkDevicesMultiboot', () => actions.linkDevicesMultiboot(['d1', 'd2']), 'Die Geräte konnten nicht verknüpft werden'],
    ['linkDevicesVmHost', () => actions.linkDevicesVmHost('d1', ['d1', 'd2']), 'Die Geräte konnten nicht verknüpft werden'],
    ['clearDeviceSessions', () => actions.clearDeviceSessions('d1'), 'Die Sitzungen konnten nicht beendet werden'],
    ['fetchLiveSessions', () => actions.fetchLiveSessions('d1'), 'Die Sitzungen konnten nicht aufgelistet werden'],
    ['exitMaintenanceMode', () => actions.exitMaintenanceMode('d1'), 'Der Wartungsmodus konnte nicht aktualisiert werden'],
    ['bulkRestoreDevices', () => actions.bulkRestoreDevices(['d1']), 'Die Geräte konnten nicht wiederhergestellt werden'],
    ['startBulkPurge', () => actions.startBulkPurge(['d1']), 'Das endgültige Löschen konnte nicht gestartet werden'],
    ['fetchPurgeRun', () => actions.fetchPurgeRun('j1'), 'Der Stand des endgültigen Löschens konnte nicht gelesen werden'],
    ['forceRebootDevice', () => actions.forceRebootDevice('d1', grant), 'Der Neustart des Geräts konnte nicht erzwungen werden'],
    ['moveDeviceOrg', () => actions.moveDeviceOrg('d1', { orgId: 'o1', siteId: 's1' }), 'Gerät konnte nicht verschoben werden'],
  ])('%s says so in that language, and shows a sentence of the server as it came', async (_name, act, text) => {
    refuse({});
    await expect(act()).rejects.toThrow(text);
    refuse({ error: 'Sentence of the server' });
    await expect(act()).rejects.toThrow('Sentence of the server');
  });

  it('a permanent delete that is refused without a readable answer', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response('<html>', { status: 502 }));
    await expect(actions.startBulkPurge(['d1'])).rejects.toThrow('Das endgültige Löschen konnte nicht gestartet werden');
  });
});
