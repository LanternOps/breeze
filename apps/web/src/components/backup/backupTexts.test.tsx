import { act, fireEvent, render, screen } from '@testing-library/react';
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

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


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
    const names = screen.getAllByRole('tab').map((tab) => tab.textContent?.replace('Beta', '').trim());
    expect(names).toEqual([
      'Übersicht', 'Überprüfung', 'Profile', 'Snapshots', 'Wiederherstellen', 'SQL Server (Beta)', 'Hyper-V (Beta)',
      'Tresor (Beta)', 'SLA (Beta)', 'Verschlüsselung', 'Wiederherstellungs-Bootstrap (Beta)',
    ]);
  });

  it('says the states of SQL Server and what could not be loaded', async () => {
    const { unmount } = render(<MssqlDashboard orgId="o1" />);
    expect((await screen.findAllByRole('button', { name: 'Datenbanken von MSSQLSERVER anzeigen' })).length).toBeGreaterThan(0);
    unmount();
    const serve = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string) => (String(url).includes('/mssql/instances') ? new Response('{}', { status: 500 }) : serve(url)));
    const failed = render(<MssqlDashboard orgId="o1" />);
    expect(await screen.findByText('Nicht geladen: SQL-Server-Instanzen (500)')).toBeTruthy();
    failed.unmount();
    fetchWithAuth.mockImplementation(async () => answer([]));
    render(<MssqlDashboard orgId="o1" />);
    expect(await screen.findByText('Keine Geräte für die SQL-Erkennung verfügbar')).toBeTruthy();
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
  it('keeps every tab in the strip and brings the one a link opens into view', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    // Each tab is 100 px wide, and the strip shows three of them.
    let scrolled = 0;
    vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(() => scrolled);
    vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation((to) => { scrolled = to; });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const at = ALL_TABS.findIndex((tab) => this.getAttribute('data-testid') === `backup-tab-${tab}`);
      const left = at < 0 ? 0 : at * 100 - scrolled;
      return { left, right: left + 100, width: 100 } as DOMRect;
    });
    try {
      const { rerender } = render(<BackupTabStrip activeTab="overview" visibleTabs={ALL_TABS} selectTab={vi.fn()} />);
      expect(screen.getAllByRole('tab')).toHaveLength(ALL_TABS.length);
      rerender(<BackupTabStrip activeTab="sla" visibleTabs={ALL_TABS} selectTab={vi.fn()} />);
      const sla = screen.getByTestId('backup-tab-sla').getBoundingClientRect();
      expect(sla.left).toBeGreaterThanOrEqual(0);
      expect(sla.right).toBeLessThanOrEqual(300);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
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
