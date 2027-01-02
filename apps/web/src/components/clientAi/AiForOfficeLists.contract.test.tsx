import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';

/**
 * What the three lists of AI for Office ask for, offer and say, through the
 * page that holds them. Written against the page before they took the shared
 * list; the list changes none of it.
 */
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth }));

import { useAuthStore } from '../../stores/auth';
import AiForOfficePage from './AiForOfficePage';

const ORG_A = '0c0c0c0c-1111-4222-8333-444455556666';
const ORG_B = '1d1d1d1d-1111-4222-8333-444455556666';
const SESSION = '5e5e5e5e-1111-4222-8333-444455556666';
const ADMIN = '/client-ai/admin';
const org = (orgId: string, orgName: string, over: Record<string, unknown> = {}) => ({
  orgId, orgName, mapped: false, entraTenantId: null, suggestedEntraTenantId: null, consentStatus: 'unknown',
  policyEnabled: false, currentMonthCostCents: 0, currentMonthMessages: 0, ...over,
});
const session = {
  id: SESSION, orgId: ORG_A, orgName: 'Alpha', clientUserId: null, userEmail: 'user@alpha.test', title: 'Budget', startedAt: '2026-06-10T09:00:00Z',
  lastActivityAt: null, turnCount: 2, totalCostCents: 5, flaggedAt: null, flagReason: null, status: 'closed', model: 'm',
  totalInputTokens: 1, totalOutputTokens: 1, flaggedBy: null, createdAt: '2026-06-10T09:00:00Z',
};
const template = (id: string, name: string, orgId: string | null) => ({
  id, orgId, partnerId: orgId ? null : 'p1', orgName: orgId ? 'Alpha' : null, name, description: null, promptBody: 'Do it', category: null, hosts: null,
  createdAt: '2026-06-10T09:00:00Z', updatedAt: '2026-06-10T09:00:00Z',
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const requests = () => fetchWithAuth.mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`);
const writes = () => requests().filter((r) => !r.startsWith('GET'));
const reads = (path: string) => requests().filter((r) => r.startsWith(`GET ${ADMIN}${path}`)).map((r) => r.slice(4 + ADMIN.length));
const open = (hash: string) => {
  window.history.replaceState(null, '', `/ai-for-office${hash}`);
  return render(<AiForOfficePage />);
};

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, tokens: { accessToken: 'token' } as never, preferencesUnread: false });
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return json({ success: true });
    if (url === `${ADMIN}/orgs`) {
      return json({ data: [org(ORG_A, 'Alpha'), org(ORG_B, 'Bravo', { mapped: true, entraTenantId: ORG_B, consentStatus: 'granted', policyEnabled: true })] });
    }
    if (url.startsWith(`${ADMIN}/sessions?`)) return json({ data: [session], pagination: { total: 1, limit: 50, offset: 0 } });
    if (url === `${ADMIN}/sessions/${SESSION}`) return json({ session, messages: [], toolExecutions: [] });
    if (url === `${ADMIN}/templates`) return json({ data: [template('t-1', 'Summary', null), template('t-2', 'Forecast', ORG_A)] });
    return json({ data: [] });
  });
});

describe('the organizations of AI for Office', () => {
  it.each(['', '#orgs', '#nonsense'])('are what a link to the page%s opens, read once', async (hash) => {
    open(hash);
    await tableRow('Alpha');
    expect(reads('/orgs')).toEqual(['/orgs']);
  });

  it('offers the set-up, the policy, and to unmap the ones that are mapped', async () => {
    open('#orgs');
    expect(rowOffers(await tableRow('Alpha'))).toEqual(['Set up', 'Edit policy']);
    expect(rowOffers(await tableRow('Bravo'))).toEqual(['Manage', 'Edit policy', 'Unmap']);
    // The link for the consent is made when a person asks for it.
    expect(requests().some((r) => r.includes('consent-url'))).toBe(false);
  });

  it('asks before it unmaps, and reads the list again', async () => {
    open('#orgs');
    fireEvent.click(rowAction(await tableRow('Bravo'), 'Unmap'));
    expect(await screen.findByRole('dialog', { name: 'Remove tenant mapping' }))
      .toHaveTextContent("Users in Bravo's Entra tenant will no longer be able to sign in to Breeze AI for Office. The org policy and usage history are kept.");
    fireEvent.click(screen.getByTestId('ai-office-unmap-confirm'));
    await waitFor(() => expect(reads('/orgs')).toEqual(['/orgs', '/orgs']));
    expect(writes()).toEqual([`DELETE ${ADMIN}/orgs/${ORG_B}/tenant-mapping`]);
  });

  it('opens the policy of the organization at its own address', async () => {
    open('#orgs');
    fireEvent.click(rowAction(await tableRow('Alpha'), 'Edit policy'));
    await waitFor(() => expect(window.location.hash).toBe(`#policy/${ORG_A}`));
  });
});

describe('the sessions of AI for Office', () => {
  it('reads the first 50, newest first as the server sends them', async () => {
    open('#sessions');
    await tableRow('Budget');
    expect(reads('/sessions')).toEqual(['/sessions?limit=50&offset=0']);
  });

  it('a link to a session reads that session and the sessions, and nothing of another tab', async () => {
    open(`#sessions/${SESSION}`);
    await waitFor(() => expect(reads('/sessions')).toHaveLength(2));
    await screen.findByRole('dialog', { name: 'Session transcript' });
    // The choices of the organization filter are the one read of the organizations.
    expect(reads('/orgs')).toEqual(['/orgs']);
    expect(window.location.hash).not.toContain('orgs.');
  });

  it('opens a session by its title, at an address of its own, and a link with that address opens it', async () => {
    const first = open('#sessions');
    fireEvent.click(within(await tableRow('Budget')).getByRole('link', { name: 'Budget' }));
    await waitFor(() => expect(reads(`/sessions/${SESSION}`)).toHaveLength(1));
    expect(window.location.hash).toContain(`#sessions/${SESSION}`);
    first.unmount();
    open(`#sessions/${SESSION}`);
    await waitFor(() => expect(reads(`/sessions/${SESSION}`)).toHaveLength(2));
    expect(await screen.findByRole('dialog', { name: 'Session transcript' })).toBeInTheDocument();
  });
});

describe('the prompt templates of AI for Office', () => {
  it('are read once and offer Edit and Delete', async () => {
    open('#templates');
    expect(rowOffers(await tableRow('Summary'))).toEqual(['Edit', 'Delete']);
    expect(rowOffers(await tableRow('Forecast'))).toEqual(['Edit', 'Delete']);
    expect(reads('/templates').filter((url) => url === '/templates')).toHaveLength(1);
  });

  it('offers nothing to who may only read them', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'client_ai_templates', action: 'read' }] } as never });
    open('#templates');
    expect(rowOffers(await tableRow('Summary'))).toEqual([]);
    expect(reads('/templates')).toEqual(['/templates']);
  });

  it('asks before it deletes, and reads the list again', async () => {
    open('#templates');
    fireEvent.click(rowAction(await tableRow('Forecast'), 'Delete'));
    expect(await screen.findByRole('dialog', { name: 'Delete template' }))
      .toHaveTextContent('Delete "Forecast"? It disappears from the add-in\'s template picker immediately.');
    fireEvent.click(screen.getByTestId('ai-office-template-delete-confirm'));
    await waitFor(() => expect(reads('/templates').filter((url) => url === '/templates')).toHaveLength(2));
    expect(writes()).toEqual([`DELETE ${ADMIN}/templates/t-2`]);
  });
});
