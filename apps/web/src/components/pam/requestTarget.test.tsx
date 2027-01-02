/** What a request asks for, in the language of the person: the name of an AI tool and not its key. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import PamAuditTab, { buildAuditCsv } from './PamAuditTab';
import PamOverviewTab from './PamOverviewTab';
import PamRequestsTab from './PamRequestsTab';
import PamRespondModal from './PamRespondModal';
import PamRevokeModal from './PamRevokeModal';
import type { ElevationRequest } from './types';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const at = '2026-06-10T12:00:00.000Z';
const request = (id: string, over: Partial<ElevationRequest> = {}): ElevationRequest => ({
  id, orgId: 'org-1', deviceId: 'dev-1', deviceHostname: 'WS-001', flowType: 'ai_tool_action', subjectUsername: 'device-user',
  toolName: 'manage_services', reason: '', status: 'pending', requestedAt: at, updatedAt: at, ...over,
});
const NAMED = request('named');
const NO_TOOL = request('no-tool', { toolName: null });
const NO_PATH = request('no-path', { flowType: 'tech_jit_admin', toolName: null });
const FROM_OUTSIDE = request('outside', { toolName: 'acme_widget_sync' });
let rows: ElevationRequest[];

beforeEach(async () => {
  vi.clearAllMocks();
  window.location.hash = '';
  rows = [NAMED, NO_TOOL, NO_PATH, FROM_OUTSIDE];
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Example' }] as never, organizationsLoaded: true, error: null });
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://example.com');
    const status = url.searchParams.get('status');
    const requests = rows.filter((r) => !status || r.status === status);
    const body = url.pathname === '/pam/active'
      ? { active: rows.map((r) => ({ ...r, status: 'approved' })) }
      : { requests, pagination: { page: 1, limit: 50, total: requests.length } };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
  await loadLocale('de-DE');
  await act(async () => { await i18n.changeLanguage('de-DE'); });
});
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

const WORDS: [string, string][] = [
  ['named', 'Dienste verwalten'], ['no-tool', 'KI-Tool-Aktion'], ['no-path', 'Rechteerhöhung'], ['outside', 'Acme widget sync'],
];

describe('the target of a request, on a German page', () => {
  it.each([
    ['the overview', () => <PamOverviewTab liveTick={0} />, 'pam-active-row-'],
    ['the requests', () => <PamRequestsTab liveTick={0} />, 'pam-request-row-'],
    ['the audit', () => <PamAuditTab liveTick={0} />, 'pam-audit-row-'],
  ] as const)('%s', async (_tab, el, testId) => {
    render(el());
    await screen.findByTestId(`${testId}named`);
    for (const [id, words] of WORDS) expect(screen.getByTestId(testId + id), id).toHaveTextContent(new RegExp(words, 'i'));
    expect(document.body).not.toHaveTextContent('manage_services');
  });

  it('the window that answers a request, also in the names of its buttons', () => {
    render(<PamRespondModal request={NAMED} onClose={() => {}} onActioned={() => {}} />);
    expect(screen.getByText('Dienste verwalten')).toBeInTheDocument();
    expect(screen.getByTestId('pam-respond-approve-toggle')).toHaveAccessibleName(/Dienste verwalten/);
  });

  it('the window that revokes an elevation', () => {
    render(<PamRevokeModal request={NO_PATH} onClose={() => {}} onActioned={() => {}} />);
    expect(screen.getByText('Rechteerhöhung')).toBeInTheDocument();
  });
});

it('a tool that the page has no name for is no missing text', async () => {
  const missing = vi.fn();
  i18n.on('missingKey', missing);
  try {
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByTestId('pam-request-row-outside');
    expect(missing.mock.calls.filter(([, , key]) => String(key).includes('acme'))).toEqual([]);
  } finally {
    i18n.off('missingKey', missing);
  }
});

it.each(['Dienste', 'manage_services'])('the search finds the tool by "%s"', async (text) => {
  render(<PamRequestsTab liveTick={0} />);
  await screen.findByTestId('pam-request-row-named');
  fireEvent.change(screen.getByTestId('pam-requests-search'), { target: { value: text } });
  fireEvent.keyDown(screen.getByTestId('pam-requests-search'), { key: 'Enter' });
  await waitFor(() => expect(screen.queryByTestId('pam-request-row-no-path')).toBeNull());
  expect(screen.getByTestId('pam-request-row-named')).toBeInTheDocument();
});

it('the exported file keeps the key of the tool and the two English words, as its other columns do', () => {
  const column = buildAuditCsv([NAMED, NO_TOOL, NO_PATH]).split('\n').map((line) => line.split(',')[7]);
  expect(column).toEqual(['"target"', '"manage_services"', '"AI tool action"', '"Elevation"']);
});
