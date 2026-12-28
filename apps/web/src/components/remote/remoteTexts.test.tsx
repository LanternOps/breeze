import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCALE_STORAGE_KEY } from '@/lib/appearance';
import { i18n, loadLocale } from '@/lib/i18n';
import EventViewer from './EventViewer';
import FileManager from './FileManager';
import ProcessManager from './ProcessManager';
import ScheduledTasks from './ScheduledTasks';

const fetchWithAuth = vi.fn();
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

const DAY = '2026-02-08T10:00:00Z';

/** Headings that show the name of their own text ("Details Title"). */
const HEADINGS = [
  'eventViewer.detailsTitle', 'sessionHistoryPage.detailsTitle', 'remoteFilesPage.errorTitle',
  'remoteTerminalPage.errorTitle', 'vncViewerPage.sessionTitle',
];
const SELF_NAMED = /title|titel|título|titre|titolo|başlığı/i;
const files = import.meta.glob<Record<string, never>>('/src/locales/*/remote.json', { eager: true, import: 'default' });

describe('headings of the remote pages', () => {
  it.each(Object.keys(files))('%s names what the heading is about', (path) => {
    const texts = HEADINGS.map((key) => key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], files[path]));
    expect(texts.filter((text) => SELF_NAMED.test(String(text)))).toEqual([]);
    expect(texts.filter((text) => typeof text !== 'string' || !text.trim())).toEqual([]);
  });
});

const textOf = (path: string, key: string) =>
  String(key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], files[path]));

describe('a text that names a button uses the words on the button', () => {
  it.each(Object.keys(files).flatMap((path) => [
    [path, 'proxyTunnelPage.closedByUser.body', 'proxyTunnelPage.sessionExpired.reconnect'],
    [path, 'trashView.truncated_one', 'trashView.emptyTrash'],
    [path, 'trashView.truncated_other', 'trashView.emptyTrash'],
    [path, 'servicesManager.cannotStopWatchdog', 'servicesManager.restartService'],
  ]))('%s %s', (path, text, button) => {
    expect(textOf(path!, text!)).toContain(textOf(path!, button!));
  });
});

describe('dates and words in the language of the console', () => {
  beforeEach(async () => {
    fetchWithAuth.mockReset();
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({
      path: '/A', data: [{ name: 'a.txt', path: '/A/a.txt', type: 'file', size: 1, modified: DAY }],
    })));
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await loadLocale('de-DE');
    await act(() => i18n.changeLanguage('de-DE'));
  });
  afterEach(async () => { window.localStorage.removeItem(LOCALE_STORAGE_KEY); await act(() => i18n.changeLanguage('en')); });

  it('writes the date of a file in the shared format', async () => {
    render(<FileManager deviceId="d" deviceHostname="h" initialPath="/A" osType="linux" />);
    expect((await screen.findByText('a.txt')).closest('tr')).toHaveTextContent(/8\. Feb\.? 2026/);
  });

  it('writes the start of a process in the shared format', () => {
    render(<ProcessManager deviceId="d" processes={[
      { pid: 7, name: 'node', user: 'x', cpuPercent: 1, memoryMb: 1, status: 'running', startTime: DAY } as never,
    ]} />);
    fireEvent.click(screen.getByText('node'));
    expect(screen.getByText(/8\. Feb\.?/)).toBeInTheDocument();
  });

  it('writes the date of an older event in the shared format', async () => {
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    try {
      render(<EventViewer deviceId="d" selectedLog="System" logs={[{ name: 'System', displayName: 'System' } as never]}
        onQueryEvents={async () => ({
          events: [{ recordId: '1', logName: 'System', level: 'Error', timeCreated: DAY, source: 'Disk', eventId: 7, message: 'event one.' }],
          hasMore: false, filterApplied: true,
        })} />);
      expect((await screen.findByText('event one.')).closest('tr')).toHaveTextContent('8.2.2026');
    } finally {
      vi.useRealTimers();
    }
  });

  it('translates the triggers of a task and its root folder', async () => {
    const task = { path: '\\Backup', folder: '\\', status: 'ready' as const };
    render(<ScheduledTasks deviceId="d" tasks={[
      { ...task, name: 'one', triggers: [{ type: 'Daily', schedule: '2026-02-08T03:00:00' }] },
      // What the list of a Windows device says, and a word nobody knows.
      { ...task, name: 'two', path: '\\two', triggers: [{ type: 'At log on' }] },
      { ...task, name: 'three', path: '\\three', triggers: [{ type: 'Moonrise' }] },
    ]} />);
    expect(await screen.findByText(/^Täglich, ab 8\. Feb\.? 2026/)).toBeInTheDocument();
    expect(screen.getByText('Bei der Anmeldung')).toBeInTheDocument();
    expect(screen.getByText('Moonrise')).toBeInTheDocument();
    expect(screen.queryByText('Task Scheduler Library')).toBeNull();
  });
});
