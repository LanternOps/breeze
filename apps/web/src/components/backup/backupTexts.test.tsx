import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { useFeaturesStore } from '../../stores/featuresStore';
import { ALL_TABS, BackupTabStrip } from './BackupTabStrip';
import BackupOverviewContent from './BackupOverviewContent';
import HypervDashboard from './HypervDashboard';
import MssqlDashboard from './MssqlDashboard';
import RecoveryBootstrapTab from './RecoveryBootstrapTab';
import RestoreWizard from './RestoreWizard';
import SLAConfigDialog from './SLAConfigDialog';
import SLADashboard from './SLADashboard';
import SnapshotBrowser from './SnapshotBrowser';
import VMRestoreWizard from './VMRestoreWizard';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  restoreAccessTokenFromCookie: vi.fn(async () => true),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

const answer = (data: unknown) => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ data }) });
const snapshot = { id: 's1', label: 'Nightly', deviceId: 'd1', deviceName: 'SRV-1', createdAt: '2026-03-28T10:00:00Z', sizeBytes: 5 };

beforeAll(async () => {
  await loadLocale('de-DE');
  await act(async () => { await i18n.changeLanguage('de-DE'); });
});
afterAll(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

beforeEach(() => {
  window.location.hash = '';
  useFeaturesStore.setState({
    loaded: true,
    configOk: true,
    previewFeatures: ['backup_vm_restore_new', 'backup_instant_boot'],
  });
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/backup/snapshots')) return answer([snapshot]);
    if (String(url).startsWith('/backup/hyperv/vms')) return answer([{ id: 'v1', deviceId: 'd1', vmName: 'VM-1', state: 'Running' }]);
    if (String(url).startsWith('/backup/mssql/instances')) return answer([{ id: 'i1', deviceId: 'd1', instanceName: 'MSSQLSERVER', databases: [], status: 'online' }]);
    return answer([]);
  });
});

describe('/backup in German', () => {
  it('names every tab', () => {
    render(<BackupTabStrip activeTab="overview" visibleTabs={ALL_TABS} selectTab={vi.fn()} />);
    const names = screen.getAllByRole('button').map((tab) => tab.textContent?.replace('Beta', '').trim());
    expect(names).toEqual([
      'Übersicht', 'Überprüfung', 'Profile', 'Snapshots', 'Wiederherstellen', 'SQL Server', 'Hyper-V',
      'Tresor', 'SLA', 'Verschlüsselung', 'Wiederherstellungs-Bootstrap',
    ]);
  });

  it('names the SLA form, its button and what is missing', async () => {
    render(<SLAConfigDialog config={null} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'SLA-Konfiguration hinzufügen' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Erstellen' })).toBeTruthy();
    fireEvent.submit(screen.getByTestId('sla-config-form'));
    expect(await screen.findByText('Geben Sie einen Namen ein.')).toBeTruthy();
  });

  it('names the steps of the restore wizard and its early access note', async () => {
    render(<RestoreWizard orgId="o1" />);
    for (const step of ['1. Snapshot auswählen', '2. Wiederherstellungstyp', '3. Dateien auswählen', '4. Ziel', '5. Überprüfen']) {
      expect(await screen.findByRole('button', { name: step })).toBeInTheDocument();
    }
    expect(screen.queryByText(/early access/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '5. Überprüfen' }));
    expect(screen.getByRole('button', { name: 'Wiederherstellung starten' })).toBeInTheDocument();
  });

  it('names the steps of the virtual machine wizard, its review and its early access note', async () => {
    render(<VMRestoreWizard orgId="o1" />);
    for (const step of ['1. Snapshot', '2. Modus', '3. Zielhost', '4. VM-Spezifikationen', '5. VM-Name', '6. Überprüfen']) {
      expect(await screen.findByRole('button', { name: step })).toBeInTheDocument();
    }
    expect(screen.queryByText(/early access/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '6. Überprüfen' }));
    expect(screen.queryByText('None selected')).toBeNull();
    expect(screen.getAllByText('Nichts ausgewählt').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Vollständige Wiederherstellung starten' })).toBeInTheDocument();
  });

  it.each([
    ['Hyper-V', () => <HypervDashboard orgId="o1" />, 'backup_hyperv'],
    ['SQL Server', () => <MssqlDashboard orgId="o1" />, 'backup_mssql'],
    ['SLA', () => <SLADashboard />, 'backup_sla'],
  ])('translates the early access note of %s', async (_name, element, feature) => {
    render(element());
    const notes = await screen.findAllByTestId(`maturity-badge-${feature}`);
    const banner = notes.find((note) => note.dataset.variant === 'banner');
    expect(banner).toHaveTextContent(/frühen Zugriff/);
    expect(banner).not.toHaveTextContent(/early access/i);
  });
});

describe('the state of a recent job', () => {
  it('is in the language of the page', async () => {
    const { statusConfig } = await import('./backupDashboardHelpers');
    const labels = Object.values(statusConfig).map((status) => i18n.t(status.labelKey, { ns: 'backup' }));
    expect(labels).toEqual([
      'Erfolgreich', 'Wird ausgeführt', 'Fehlgeschlagen', 'Teilweise', 'Abgeschlossen mit Fehlern', 'In der Warteschlange', 'Abgebrochen', 'Warnung',
    ]);
    expect(BackupOverviewContent).toBeTruthy();
  });
});

describe('changed block tracking', () => {
  const files = import.meta.glob<{ hypervDashboard: { on: string; off: string } }>('/src/locales/*/backup.json', { eager: true, import: 'default' });
  it.each([
    ['en', 'On', 'Off'], ['de-DE', 'Ein', 'Aus'], ['es-419', 'Activado', 'Desactivado'], ['fr-CA', 'Activé', 'Désactivé'],
    ['fr-FR', 'Activé', 'Désactivé'], ['it-IT', 'Attivo', 'Non attivo'], ['pt-BR', 'Ligado', 'Desligado'], ['tr-TR', 'Açık', 'Kapalı'],
  ])('says on and off in %s', (locale, on, off) => {
    const { hypervDashboard } = files[`/src/locales/${locale}/backup.json`]!;
    expect([hypervDashboard.on, hypervDashboard.off]).toEqual([on, off]);
  });
});

describe('the tab strip on a narrow screen', () => {
  it('scrolls sideways to the tab a link opens, and not up or down', async () => {
    const rect = (left: number, right: number) => ({ left, right, top: 0, bottom: 40, width: right - left, height: 40, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName !== 'BUTTON') return rect(0, 360);
      return this.textContent?.startsWith('SLA') ? rect(900, 1000) : rect(0, 100);
    });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
    const content = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(1250);
    try {
      const { rerender } = render(<BackupTabStrip activeTab="overview" visibleTabs={ALL_TABS} selectTab={vi.fn()} />);
      const strip = screen.getByTestId('backup-tabs');
      strip.style.overflowX = 'auto';
      expect(strip.scrollLeft).toBe(0);
      rerender(<BackupTabStrip activeTab="sla" visibleTabs={ALL_TABS} selectTab={vi.fn()} />);
      await waitFor(() => expect(strip.scrollLeft).toBe(640));
      expect(document.documentElement.scrollTop).toBe(0);
    } finally {
      bounds.mockRestore(); width.mockRestore(); content.mockRestore();
    }
  });
});

describe('the columns on a narrow screen', () => {
  // A grid without columns, or with a bare 1fr, grows to its widest table.
  it.each([
    ['Recovery Bootstrap', () => <RecoveryBootstrapTab />, 'recovery-columns'],
    ['Snapshots', () => <SnapshotBrowser />, 'snapshot-columns'],
  ])('%s keeps its tables inside the page', async (_name, element, testId) => {
    render(element());
    const classes = (await screen.findByTestId(testId)).className.split(' ');
    expect(classes).toContain('grid-cols-1');
    expect(classes.join(' ')).not.toMatch(/[[_][\d.]+fr/);
  });
});
