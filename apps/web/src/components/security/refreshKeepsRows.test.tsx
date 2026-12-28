import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import DevicePlaybookHistory from '../devices/DevicePlaybookHistory';
import DnsSecurityEventsTab from '../dnsSecurity/DnsSecurityEventsTab';
import DnsSecurityPoliciesTab from '../dnsSecurity/DnsSecurityPoliciesTab';
import MonitorActivityTab from '../monitoring/MonitorActivityTab';
import PeripheralActivityLog from '../peripherals/PeripheralActivityLog';
import PeripheralPoliciesList from '../peripherals/PeripheralPoliciesList';
import FindingsTab from '../sensitiveData/FindingsTab';
import PoliciesTab from '../sensitiveData/PoliciesTab';
import ScansTab from '../sensitiveData/ScansTab';
import AdminAuditPage from './AdminAuditPage';
import DeviceSecurityStatus from './DeviceSecurityStatus';
import RecommendationsPage from './RecommendationsPage';
import ScoreDetailPage from './ScoreDetailPage';
import SecurityScanManager from './SecurityScanManager';
import ThreatList from './ThreatList';
import TrendsPage from './TrendsPage';
import { answer, FAULTS, refuse, serve, type Handler } from './readStatesTestKit';

beforeEach(() => {
  cleanup();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }, { resource: 'alerts', action: 'write' }] } } as never);
  window.history.replaceState(null, '', '/');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const at = '2026-05-01T10:00:00.000Z';
const click = (name: RegExp) => { fireEvent.click(screen.getAllByRole('button', { name })[0]!); };
const refresh = () => click(/refresh/i);
const paged = (data: unknown[]) => ({ data, pagination: { page: 1, limit: 50, total: data.length, totalPages: 1 }, summary: null });
const ok: Handler = () => answer({ success: true });

interface Page {
  name: string;
  el: ReactElement;
  url: string;
  /** `<id>-stale`, `<id>-stale-retry`. */
  id: string;
  /** The answer that shows `row-kept`. */
  full: unknown;
  others?: Record<string, Handler>;
  /** What reads the same list again. */
  again: () => void | Promise<void>;
  /** Default: `row-kept`. */
  shown?: RegExp;
}

const PAGES: Page[] = [
  {
    name: 'Threats of a device', el: <ThreatList />, url: '/security/threats', id: 'security-threat-list', again: refresh,
    full: paged([{ id: 't1', deviceId: 'd1', deviceName: 'WS-1', name: 'row-kept', category: 'malware', severity: 'high', status: 'active', detectedAt: at, filePath: '/a' }]),
  },
  {
    name: 'Admin audit', el: <AdminAuditPage />, url: '/security/admin-audit', id: 'security-admin-audit', again: refresh,
    full: paged([{ deviceId: 'd1', deviceName: 'row-kept', os: 'windows', totalAdmins: 0, adminAccounts: [], hasIssues: false, issueTypes: [] }]),
  },
  {
    name: 'Recommendations', el: <RecommendationsPage />, url: '/security/recommendations', id: 'recommendations', again: refresh,
    full: paged([{ id: 'r1', orgId: 'o1', title: 'row-kept', description: 'd', category: 'firewall', priority: 'high', status: 'open', impact: 'high', effort: 'low', affectedDevices: 1, steps: [] }]),
  },
  {
    name: 'Score', el: <ScoreDetailPage />, url: '/security/score-breakdown', id: 'security-score', again: refresh, shown: /71\/100/,
    full: { data: { overallScore: 71, grade: 'C', devicesAudited: 4, components: [] } },
  },
  {
    name: 'Trends', el: <TrendsPage />, url: '/security/trends', id: 'security-trends', again: refresh, shown: /^71$/,
    full: { data: { period: '30d', dataPoints: [{ timestamp: at, overall: 71 }], summary: { current: 71, previous: 70, change: 1, trend: 'improving' } } },
  },
  {
    name: 'Device security status', el: <DeviceSecurityStatus deviceId="d1" showAvActions />, url: '/security/status', id: 'device-security-status', others: { '/security/scan/d1': ok },
    again: () => click(/scan/i),
    full: { data: { deviceId: 'd1', deviceName: 'row-kept', provider: { name: 'Defender', vendor: 'M' }, realTimeProtection: true, firewallEnabled: true, encryptionStatus: 'encrypted', status: 'protected', threatsDetected: 0 } },
  },
  {
    name: 'Scans of the fleet', el: <SecurityScanManager />, url: '/security/scans?state=ended', id: 'security-scan-history',
    others: {
      '/devices/options': () => answer({ data: [{ id: 'd1', hostname: 'pc-1', displayName: null, osType: 'windows', status: 'online', siteId: 's', orgId: 'o' }], page: { hasMore: false, nextCursor: null, total: 1, limit: 50 } }),
      '/security/scan/d1': ok,
    },
    again: async () => {
      fireEvent.click(await screen.findByRole('checkbox', { name: /pc-1/ }));
      const start = screen.getByRole('button', { name: 'Start scan' });
      await waitFor(() => expect(start).toBeEnabled());
      fireEvent.click(start);
    },
    full: { data: [{ id: 's1', deviceId: 'd1', deviceName: 'row-kept', scanType: 'quick', status: 'completed', startedAt: at, finishedAt: at, threatsFound: 0, durationSeconds: 3 }] },
  },
  {
    name: 'Findings', el: <FindingsTab />, url: '/sensitive-data/report', id: 'sensitive-findings', others: { '/sensitive-data/remediate': ok },
    again: () => click(/^accept/i),
    full: paged([{ id: 'f1', deviceId: 'd1', deviceName: 'WS-1', filePath: 'row-kept', dataType: 'pii', risk: 'high', status: 'open', matchCount: 1, lastSeenAt: at }]),
  },
  {
    name: 'Sensitive data scans', el: <ScansTab />, url: '/sensitive-data/scans', id: 'sensitive-scans', again: refresh,
    full: { data: [{ id: 'scan-0001', orgId: 'o', deviceId: 'd1', deviceName: 'row-kept', policyId: null, status: 'completed', startedAt: at, completedAt: at, createdAt: at }] },
  },
  {
    name: 'Sensitive data policies', el: <PoliciesTab />, url: '/sensitive-data/policies', id: 'sensitive-policies',
    again: () => { fireEvent.click(screen.getByText('row-kept').closest('tr')!.querySelectorAll('button')[0]!); },
    full: { data: [{ id: 'p1', name: 'row-kept', orgId: 'o', detectionClasses: ['pci'], isActive: true, schedule: null, scope: {} }] },
  },
  {
    name: 'DNS events', el: <DnsSecurityEventsTab />, url: '/dns-security/events', id: 'dns-events', again: refresh,
    full: { data: [{ id: 'e1', timestamp: at, domain: 'row-kept', action: 'blocked', sourceHostname: 'h' }], pagination: { total: 1, nextCursor: null }, window: { start: at } },
  },
  {
    name: 'Peripheral policies', el: <PeripheralPoliciesList />, url: '/peripherals/policies', id: 'peripheral-policies', again: refresh,
    full: { data: [{ id: 'p1', name: 'row-kept', deviceClass: 'storage', action: 'block', isActive: true }] },
  },
  {
    name: 'Peripheral activity', el: <PeripheralActivityLog />, url: '/peripherals/activity', id: 'peripheral-activity', again: refresh,
    full: { data: [{ id: 'a1', eventType: 'blocked', peripheralType: 'storage', deviceId: 'd', deviceName: 'row-kept', occurredAt: at }], pagination: { total: 1 } },
  },
  {
    name: 'Playbook runs', el: <DevicePlaybookHistory deviceId="d1" />, url: '/api/playbooks/executions', id: 'device-playbook-history', again: refresh,
    full: { executions: [{ execution: { id: 'run', status: 'completed', currentStepIndex: 0, steps: [], rollbackExecuted: false, triggeredBy: 'ai', createdAt: at }, playbook: { id: 'p', name: 'row-kept', category: 'disk' }, device: null }] },
  },
  {
    name: 'Monitor activity', el: <MonitorActivityTab monitorId="m1" />, url: '/monitor-definitions/m1/devices', id: 'monitor-activity',
    again: async () => {
      fireEvent.click(screen.getAllByTestId('monitor-devices-list-menu-agent:d1')[0]!);
      fireEvent.click(screen.getByTestId('monitor-devices-list-action-monitor-reset-agent:d1'));
      fireEvent.click(await screen.findByTestId('monitor-activity-reset-confirm'));
    },
    full: { data: [{ deviceId: 'd1', deviceName: 'row-kept', lastState: 'ok', openSince: null, episodesInWindow: 0, escalatedAt: at, responsesPaused: false }] },
  },
];

/** The first read works, the later ones answer with `later`. Writes always work. */
async function readTwice({ el, url, full, others, again, shown = /row-kept/ }: Page, later: Handler) {
  let read = 0;
  const routes: Record<string, Handler> = {
    ...others,
    [url]: (asked, init) => {
      if ((init?.method ?? 'GET') !== 'GET') return ok(asked, init);
      read += 1;
      return read === 1 ? answer(full) : later(asked, init);
    },
  };
  serve(fetchWithAuth, routes);
  render(el);
  await screen.findAllByText(shown);
  await again();
  return { routes };
}

describe.each(PAGES)('$name: a refresh that fails', (page) => {
  const shown = page.shown ?? /row-kept/;

  it.each(FAULTS)('keeps what was read under a notice after %s, and Retry takes the notice away', async (_name, fault) => {
    const { routes } = await readTwice(page, fault);
    const retry = await screen.findByTestId(`${page.id}-stale-retry`);
    expect(screen.getAllByText(shown).length).toBeGreaterThan(0);
    expect(screen.getByTestId(`${page.id}-stale`)).toHaveTextContent(/could not be refreshed|earlier/i);
    expect(screen.queryByTestId(`${page.id}-error`)).toBeNull();
    routes[page.url] = () => answer(page.full);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId(`${page.id}-stale`)).toBeNull());
    expect(screen.getAllByText(shown).length).toBeGreaterThan(0);
  });

  it('takes the rows away when it is refused, without a Retry', async () => {
    await readTwice(page, refuse);
    await waitFor(() => expect(screen.queryAllByText(shown)).toHaveLength(0));
    expect(document.body).toHaveTextContent(/Access denied/i);
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });
});

describe('Threats of a device: a batch before a refresh that fails', () => {
  it('drops the ticks with the batch, so that it is not sent twice', async () => {
    const [threats] = PAGES;
    await readTwice({
      ...threats!,
      others: { '/security/threats/t1/quarantine': ok },
      again: async () => {
        fireEvent.click(screen.getAllByTestId('threat-row-select-t1')[0]!);
        fireEvent.click(screen.getByTestId('threat-bulk-quarantine'));
        fireEvent.click(await screen.findByTestId('threat-action-confirm'));
      },
    }, FAULTS[0]![1]);
    await screen.findByTestId('security-threat-list-stale');
    expect(screen.queryByTestId('threat-bulk-quarantine')).toBeNull();
  });
});
