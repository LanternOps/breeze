import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import PamAuditTab, { buildAuditCsv } from './PamAuditTab';
import PamOverviewTab from './PamOverviewTab';
import PamRequestsTab from './PamRequestsTab';
import PamRespondModal from './PamRespondModal';
import PamRulesTab from './PamRulesTab';
import { decisionAttribution, type ElevationRequest } from './types';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const at = '2026-06-10T12:00:00.000Z';
const request = (id: string, over: Partial<ElevationRequest> = {}): ElevationRequest => ({
  id, orgId: 'org-1', deviceId: 'dev-1', deviceHostname: 'WS-001', flowType: 'uac_intercept', subjectUsername: 'device-user',
  targetExecutablePath: 'C:\\setup.exe', reason: '', status: 'pending', requestedAt: at, updatedAt: at, ...over,
});
const requests = [
  request('p'),
  request('a', { status: 'approved', flowType: 'tech_jit_admin', approvedByName: 'Jane Admin', approvedAt: at, expiresAt: at }),
  request('d', { status: 'denied', flowType: 'ai_tool_action', toolName: 'run_script', decisionSource: 'pam_rule', pamRuleName: 'No scripts' }),
];
const rule = { id: 'r1', orgId: 'org-1', name: 'Rule', enabled: true, priority: 1, matchSigner: 'Example', verdict: 'auto_deny', createdAt: at, updatedAt: at };

beforeEach(async () => {
  vi.clearAllMocks();
  window.location.hash = '';
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Example' }] as never, organizationsLoaded: true, error: null });
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://example.com');
    if (init?.method === 'PUT') return answer({ success: true });
    if (url.pathname === '/pam/active') return answer({ active: [requests[1]] });
    if (url.pathname === '/pam/config') return answer({ config: { defaultUnmatchedVerdict: 'require_approval' } });
    if (url.pathname === '/pam/rules') return answer({ rules: [rule] });
    const status = url.searchParams.get('status');
    const rows = requests.filter((r) => !status || r.status === status);
    return answer({ requests: rows, signerGroups: [], data: [], pagination: { page: 1, limit: 50, total: rows.length } });
  });
  await loadLocale('de-DE');
  await act(async () => { await i18n.changeLanguage('de-DE'); });
});
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

const options = (testId: string) =>
  within(screen.getByTestId(testId)).getAllByRole<HTMLOptionElement>('option').map((o) => [o.value, o.textContent]);
const STATUSES = ['', 'pending', 'approved', 'auto_approved', 'actuating', 'denied', 'expired', 'revoked', 'withdrawn'];

describe('Status, flow and verdict in the language of the person', () => {
  it('the audit list and its filters, which still send the plain value', async () => {
    render(<PamAuditTab liveTick={0} />);
    const row = await screen.findByTestId('pam-audit-row-a');
    expect(row).toHaveTextContent('Genehmigt');
    expect(row).toHaveTextContent('JIT-Adminrechte');
    expect(screen.getByTestId('pam-audit-decided-by-a')).toHaveTextContent('von Jane Admin');
    expect(screen.getByTestId('pam-audit-decided-by-d')).toHaveTextContent('Regel · No scripts');
    expect(options('pam-audit-filter-status').map(([value]) => value)).toEqual(STATUSES);
    expect(options('pam-audit-filter-status')).toContainEqual(['auto_approved', 'Autom. genehmigt']);
    expect(options('pam-audit-filter-flow')).toContainEqual(['ai_tool_action', 'KI-Tool-Aktion']);
    fireEvent.change(screen.getByTestId('pam-audit-filter-status'), { target: { value: 'denied' } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('status=denied'))).toBe(true));
    expect(window.location.hash).toContain('auditStatus=denied');
  });

  it('the exported file keeps the plain values', () => {
    const [, line] = buildAuditCsv([requests[1]!]).split('\n');
    expect(line).toContain('approved');
    expect(line).toContain('tech_jit_admin');
    expect(line).not.toContain('Genehmigt');
  });

  it('the requests and their filters', async () => {
    window.location.hash = '#requests&status=all';
    render(<PamRequestsTab liveTick={0} />);
    const row = await screen.findByTestId('pam-request-row-p');
    expect(row).toHaveTextContent('Ausstehend');
    expect(row).toHaveTextContent('UAC-Abfrage');
    expect(screen.getByTestId('pam-decided-by-a')).toHaveTextContent('von Jane Admin');
    expect(new Set(options('pam-filter-status').map(([value]) => value))).toEqual(new Set(STATUSES));
    expect(options('pam-filter-status')).toContainEqual(['withdrawn', 'Zurückgezogen']);
    expect(options('pam-filter-flow')).toContainEqual(['uac_intercept', 'UAC-Abfrage']);
  });

  it('the overview, also where a part could not be read', async () => {
    const normal = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (String(url).includes('status=expired') ? answer({}, 500) : normal(url, init)));
    render(<PamOverviewTab liveTick={0} />);
    const row = await screen.findByTestId('pam-active-row-a');
    expect(row).toHaveTextContent('JIT-Adminrechte');
    expect(row).toHaveTextContent('Genehmigt');
    expect(screen.getByTestId('pam-decided-by-d')).toHaveTextContent('Regel · No scripts');
    expect(screen.getByTestId('pam-recent-failed')).toHaveTextContent('Abgelaufen: nicht gelesen');
  });

  it('the window that answers a request', () => {
    render(<PamRespondModal request={requests[0]!} onClose={() => {}} onActioned={() => {}} />);
    expect(screen.getByRole('dialog')).toHaveTextContent('UAC-Abfrage');
  });

  it('the verdict of a rule, and the message about the default one', async () => {
    render(<PamRulesTab />);
    expect(await screen.findByTestId('pam-rule-row-r1')).toHaveTextContent('Automatische Ablehnung');
    fireEvent.change(await screen.findByTestId('pam-default-unmatched-verdict'), { target: { value: 'auto_deny' } });
    fireEvent.click(screen.getByTestId('pam-default-verdict-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: expect.stringContaining('Automatische Ablehnung'),
    })));
  });
});

it('in English the words are the ones that were there before', async () => {
  await act(async () => { await i18n.changeLanguage('en'); });
  const t = i18n.getFixedT('en', 'security');
  const words = i18n.getResource('en', 'security', 'pamWords') as Record<string, unknown>;
  expect(words).toMatchObject({
    status: {
      pending: 'Pending', approved: 'Approved', auto_approved: 'Auto-approved', denied: 'Denied',
      expired: 'Expired', revoked: 'Revoked', actuating: 'Actuating', withdrawn: 'Withdrawn',
    },
    flow: { uac_intercept: 'UAC intercept', tech_jit_admin: 'Tech JIT admin', ai_tool_action: 'AI tool action' },
    verdict: { auto_approve: 'Auto-approve', auto_deny: 'Auto-deny', require_approval: 'Require approval', ignore: 'Ignore' },
  });
  expect(decisionAttribution(t, requests[1]!)).toBe('by Jane Admin');
  expect(decisionAttribution(t, request('x', { status: 'denied', decisionSource: 'software_policy' }))).toBe('Policy · Software policy');
  expect(decisionAttribution(t, request('x', { status: 'denied', decisionSource: 'pam_rule' }))).toBe('Rule · PAM rule');
  expect(decisionAttribution(t, request('x'))).toBeNull();
});
