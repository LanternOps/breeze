import type { ReactElement } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, loadLocale } from '../../lib/i18n';
import { formatTimeAgo } from '../../lib/formatTime';
import { fetchWithAuth } from '../../stores/auth';
import { getDeviceRoleSourceLabel } from '../../lib/deviceRoles';
import { familyLabel } from './anomalyEpisodeSentence';
import DeviceActivityFeed from './DeviceActivityFeed';
import DeviceComplianceTab from './DeviceComplianceTab';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';
import DeviceEventLogViewer from './DeviceEventLogViewer';
import DeviceHardwareInventory from './DeviceHardwareInventory';
import DeviceIpHistoryTab from './DeviceIpHistoryTab';
import DeviceLogsTab from './DeviceLogsTab';
import DeviceOneDriveTab from './DeviceOneDriveTab';
import DeviceVaultStatus from '../backup/DeviceVaultStatus';
import Breadcrumbs from '../layout/Breadcrumbs';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);
const HOUR_AGO = new Date(Date.now() - 65 * 60_000).toISOString();

/** Answers each read whose address contains the key. */
function answer(reads: Record<string, unknown>) {
  fetchMock.mockImplementation(async (url: string) => {
    const key = Object.keys(reads).filter((part) => String(url).includes(part)).sort((a, b) => b.length - a.length)[0];
    if (key && reads[key] === null) return new Response('{}', { status: 500 });
    return new Response(JSON.stringify(key ? reads[key] : { data: [] }), { status: 200 });
  });
}

const event = (over: Record<string, unknown>) => ({
  id: 'e1', timestamp: HOUR_AGO, action: 'device.move_org.target', message: 'device › move org › target', category: 'device',
  result: 'success', actor: { type: 'user', name: 'Ada', email: null }, resource: { type: 'device', id: 'd1', name: 'host-1' },
  initiatedBy: 'schedule', details: null, errorMessage: null, ipAddress: null, ...over,
});

async function shown(ui: ReactElement, wait: string | RegExp) {
  render(ui);
  await waitFor(() => expect(document.body.textContent).toMatch(wait));
  return document.body.textContent ?? '';
}

describe('the device record speaks the operator language', () => {
  beforeAll(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
  afterAll(async () => { await i18n.changeLanguage('en'); });
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('Activities: filters, badges, times and the names of the audit trail', async () => {
    answer({ '/events': { data: [
      event({}),
      event({ id: 'e2', action: 'agent.heartbeat.state_change', message: 'agent › heartbeat › state change', category: 'agent', result: 'denied', initiatedBy: 'agent' }),
    ], pagination: { page: 1, limit: 50, total: 2 } } });
    const text = await shown(<DeviceEventLogViewer deviceId="d1" />, /Ada/);
    for (const word of ['Alle Kategorien', 'Alle Auslöser', 'Zeitplan', 'Verweigert', 'Gerät aus einer anderen Organisation übernommen', 'Gerätestatus geändert', formatTimeAgo(HOUR_AGO)]) {
      expect(text).toContain(word);
    }
    expect(text).not.toMatch(/All categories|All sources|Schedule|Denied|h ago|move org|state change/);
  });

  it('the activity rail uses the same names and times', async () => {
    answer({ '/events': { data: [event({})] }, '/alerts': { data: [] } });
    const text = await shown(<DeviceActivityFeed deviceId="d1" />, /Ada/);
    expect(text).toContain('Gerät aus einer anderen Organisation übernommen');
    expect(text).toContain(formatTimeAgo(HOUR_AGO));
    expect(text).not.toMatch(/h ago|move org|Schedule/);
  });

  it('Event log: levels, categories and sources', async () => {
    const text = await shown(<DeviceLogsTab deviceId="d1" osType="windows" />, /Alle/);
    expect(text).toContain('Kritisch');
    expect(text).toContain('Anwendung');
    expect(text).not.toMatch(/Critical|Warning|Application/);
  });

  it('Compliance: the states', async () => {
    answer({ '/compliance': { data: [{ id: 'c1', status: 'non_compliant', policyId: 'p1', policyName: 'P', configItemName: null, updatedAt: HOUR_AGO, lastCheckedAt: null, details: null }] } });
    const text = await shown(<DeviceComplianceTab deviceId="d1" />, /Nicht konform/);
    expect(text).toContain('Konformitätsregel');
  });

  it('IP history: how an address was assigned', async () => {
    const row = { id: 'i1', interfaceName: 'eth0', ipAddress: '192.0.2.4', ipType: 'ipv4', assignmentType: 'static', firstSeen: HOUR_AGO, lastSeen: HOUR_AGO, isActive: true };
    answer({ '/ip-history': { data: [row, { ...row, id: 'i2', assignmentType: 'unknown' }] } });
    await shown(<DeviceIpHistoryTab deviceId="d1" />, /192\.0\.2\.4/);
    const cells = Array.from(document.querySelectorAll('tbody')).map((b) => b.textContent).join(' ');
    expect(cells).toContain('Statisch');
    expect(cells).toContain('Unbekannt');
    expect(cells).not.toMatch(/Static|Unknown/);
  });

  it('Effective config: names and values of the settings', async () => {
    answer({ '/effective': {
      deviceId: 'd1', inheritanceChain: [{ level: 'organization', targetId: 'o1', policyId: 'p1', policyName: 'P', priority: 0, featureTypes: ['maintenance'] }],
      features: { maintenance: { featureType: 'maintenance', featurePolicyId: null, sourceLevel: 'organization', sourceTargetId: 'o1', sourcePolicyId: 'p1', sourcePolicyName: 'P', sourcePriority: 0,
        inlineSettings: { windowStart: '18:00', durationHours: 3, recurrence: 'weekly', dayOfWeek: 'sat', timezone: 'UTC' } } },
    } });
    const text = await shown(<DeviceEffectiveConfigTab deviceId="d1" />, /18:00/);
    expect(text).toContain('Dauer (Stunden): 3');
    expect(text).toContain('Wiederholung: wöchentlich am Samstag');
    expect(text).toContain('Aus 1 zugewiesener Richtlinie ermittelt');
    expect(text).toContain('1 durchgesetzte Funktion');
    expect(text).not.toMatch(/recurrence|duration hours|weekly/i);
  });

  it('Hardware: what was not reported', async () => {
    answer({ '/hardware': { data: { hardware: {}, networkAdapters: [{}], diskDrives: [{}] } }, '/hardware-health': null });
    const text = await shown(<DeviceHardwareInventory deviceId="d1" />, /Nicht gemeldet/);
    expect(text).not.toMatch(/Not reported/);
  });

  it('Backup vault: states', async () => {
    answer({ '/backup/vault': { data: [{ id: 'v1', deviceId: 'd1', isActive: true, lastSyncStatus: null, lastSyncAt: null, vaultPath: 'D:/v' }] } });
    const text = await shown(<DeviceVaultStatus deviceId="d1" />, /Noch nie synchronisiert/);
    expect(text).not.toContain('Never synced');
  });

  it('OneDrive: states, folders and headings', async () => {
    answer({ '/state': { state: {
      signedIn: true, filesOnDemandOn: false, oneDriveVersion: null, lastReportedAt: new Date().toISOString(),
      kfmFolderStates: { Desktop: 'redirected' }, entitledLibraries: [], mountedLibraries: null, driftEntries: [],
    } } });
    render(<DeviceOneDriveTab deviceId="d-1" />);
    await waitFor(() => expect(document.body).toHaveTextContent('Angemeldet'));
    for (const text of ['Dateien bei Bedarf: Aus', 'Schreibtisch', 'Umgeleitet', 'Zugewiesene Bibliotheken', 'Keine zugewiesen.', 'Unbekannt: Das Gerät']) {
      expect(document.body).toHaveTextContent(text);
    }
    expect(document.body).not.toHaveTextContent(/Signed in|Desktop|None|Unknown|Reported/);
  });

  it('shared words: role source, metric names, breadcrumbs', () => {
    expect(getDeviceRoleSourceLabel('auto')).toBe('Automatisch erkannt');
    expect(familyLabel('disk_write', i18n.getFixedT('de-DE', 'devices'))).toBe('Schreiben auf Datenträger');
    render(<Breadcrumbs items={[{ labelKey: 'devices:deviceDetailPage.devices', href: '/devices' }, { labelKey: 'pages:titles.devicesUnassigned' }]} />);
    expect(screen.getByRole('link').textContent).toBe('Geräte');
  });
});
