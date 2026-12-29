import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { CveDrawer } from './CveDrawer';
import { SoftwareGroupDrawer } from './SoftwareGroupDrawer';
import { SoftwareGroupTable } from './SoftwareGroupTable';
import VulnerabilityFleetPage from './VulnerabilityFleetPage';
import { VulnerabilityTable } from './VulnerabilityTable';
import { DEFAULT_FILTERS } from './VulnEmptyState';
import { answer, FAULTS, refuse, serve, settle, type Handler } from '../security/readStatesTestKit';
import { orgScopeChanged } from '../../lib/orgScopeStamp';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

const group = { groupKey: 'sw:x', name: 'Browser', vendor: null, versions: [], worstSeverity: 'high', maxRiskScore: 5, deviceCount: 1, cveCount: 1, kevCveCount: 0, patchReadyDeviceCount: 0, targetVersion: null };
const cve = { id: '1', cveId: 'CVE-2026-1', cvssScore: 9, severity: 'high', knownExploited: false, epssScore: null, riskScore: 5, deviceCount: 1, patchAvailable: false, patchReadyDeviceCount: 0, statuses: ['open'] };

const TABLES = [
  ['the software table', '/vulnerabilities/software', group, 'software-group-row-sw:x', 'software-group-table',
    (filters: typeof DEFAULT_FILTERS, refreshKey: number) => <SoftwareGroupTable filters={filters} refreshKey={refreshKey} emptyVariant="clean" onSelectGroup={() => {}} onClearFilters={() => {}} />],
  ['the CVE table', '/vulnerabilities', cve, 'vulnerability-row-1', 'vulnerability-table',
    (filters: typeof DEFAULT_FILTERS, refreshKey: number) => <VulnerabilityTable filters={filters} refreshKey={refreshKey} emptyVariant="clean" onSelectCve={() => {}} onClearFilters={() => {}} />],
] as const;

describe.each(TABLES)('%s', (_name, url, row, rowId, testId, table) => {
  const good: Handler = () => answer({ items: [row], hasMore: false });

  it('says that access is missing after a refusal, without Retry', async () => {
    serve(fetchWithAuth, { [url]: refuse });
    render(table(DEFAULT_FILTERS, 0));
    expect(await screen.findByTestId(`${testId}-error`)).toHaveTextContent('Access denied');
    expect(screen.queryByTestId(`${testId}-error-retry`)).toBeNull();
    expect(screen.queryByTestId(`${testId}-empty`)).toBeNull();
  });

  it.each(FAULTS)('keeps its rows under a notice when a refresh fails with %s', async (_n, fault) => {
    const routes: Record<string, Handler> = { [url]: good };
    serve(fetchWithAuth, routes);
    const { rerender } = render(table(DEFAULT_FILTERS, 0));
    await screen.findAllByTestId(rowId);
    routes[url] = fault;
    rerender(table(DEFAULT_FILTERS, 1));
    const retry = await screen.findByTestId(`${testId}-stale-retry`);
    expect(screen.getAllByTestId(rowId).length).toBeGreaterThan(0);
    routes[url] = good;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId(`${testId}-stale`)).toBeNull());
  });

  it('takes its rows away when a refresh fails after another organization came into view', async () => {
    const routes: Record<string, Handler> = { [url]: good };
    serve(fetchWithAuth, routes);
    const { rerender } = render(table(DEFAULT_FILTERS, 0));
    await screen.findAllByTestId(rowId);
    routes[url] = () => answer({}, 500);
    orgScopeChanged();
    rerender(table(DEFAULT_FILTERS, 1));
    expect(await screen.findByTestId(`${testId}-error-retry`)).toBeInTheDocument();
    expect(screen.queryAllByTestId(rowId)).toHaveLength(0);
  });

  it('takes its rows away after a refused refresh, and rows of other filters after any failure', async () => {
    const routes: Record<string, Handler> = { [url]: good };
    serve(fetchWithAuth, routes);
    const { rerender } = render(table(DEFAULT_FILTERS, 0));
    await screen.findAllByTestId(rowId);
    routes[url] = refuse;
    rerender(table(DEFAULT_FILTERS, 1));
    expect(await screen.findByTestId(`${testId}-error`)).toBeInTheDocument();
    expect(screen.queryAllByTestId(rowId)).toHaveLength(0);

    routes[url] = good;
    rerender(table(DEFAULT_FILTERS, 2));
    await screen.findAllByTestId(rowId);
    routes[url] = () => answer({}, 500);
    rerender(table({ ...DEFAULT_FILTERS, kevOnly: true }, 2));
    expect(await screen.findByTestId(`${testId}-error-retry`)).toBeInTheDocument();
    expect(screen.queryAllByTestId(rowId)).toHaveLength(0);
  });
});

describe('the drawers', () => {
  it.each([
    ['CveDrawer', <CveDrawer key="c" cveId="CVE-2026-1" onClose={() => {}} onActionComplete={() => {}} />],
    ['SoftwareGroupDrawer', <SoftwareGroupDrawer key="s" groupKey="sw:x" onClose={() => {}} onActionComplete={() => {}} onSelectCve={() => {}} />],
  ])('%s says that access is missing after a refusal, without Retry', async (_name, drawer) => {
    serve(fetchWithAuth, { '/vulnerabilities': refuse });
    render(drawer);
    expect(await screen.findByTestId('vuln-drawer-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('vuln-drawer-error-retry')).toBeNull();
  });
});

it('the totals say that access is missing after a refusal, without Retry', async () => {
  serve(fetchWithAuth, { '/vulnerabilities/stats': refuse, '/vulnerabilities': () => answer({ items: [], hasMore: false }) });
  render(<VulnerabilityFleetPage />);
  expect(await screen.findByTestId('vuln-stats-denied')).toBeInTheDocument();
  await settle();
  expect(screen.queryByTestId('vuln-stats-retry')).toBeNull();
});
