import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';

/**
 * What the library of agreement templates asks for, offers and says. Written
 * against the page before it took the shared list; the list changes none of it.
 */
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', async (original) => ({ ...(await original<typeof import('@/lib/navigation')>()), navigateTo }));

import { useAuthStore } from '../../stores/auth';
import { entityHref } from '../shared/EntityLink';
import TemplatesPage from './TemplatesPage';

const LIST = '/contracts/contract-templates';
const template = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, description: null, ownerScope: 'partner', orgId: null, partnerId: 'p1', status: 'active',
  createdBy: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', latestVersion: null, ...over,
});
const ROWS = [
  template('t-1', 'MSA'),
  template('t-2', 'Work order', { ownerScope: 'organization', orgId: 'org-1', partnerId: null }),
  template('t-3', 'Old terms', { status: 'archived' }),
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const requests = () => fetchWithAuth.mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`);
const reads = (url: string) => requests().filter((request) => request === `GET ${url}`).length;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/agreements/templates');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/usage')) return json({ data: { quoteCount: 3, signedCount: 7 } });
    if (init?.method) return json({ data: { ok: true } });
    if (url.startsWith('/orgs/organizations')) return json({ data: [{ id: 'org-1', name: 'Acme' }] });
    return json({ data: url.includes('includeArchived') ? ROWS : ROWS.slice(0, 2) });
  });
});

describe('the library of agreement templates: requests, actions and links', () => {
  it('reads the templates once, and with the archived ones when they are asked for', async () => {
    render(<TemplatesPage />);
    await tableRow('MSA');
    expect(reads(LIST)).toBe(1);
    expect(screen.queryByText('Old terms')).toBeNull();
    fireEvent.click(screen.getByLabelText('Show archived'));
    await tableRow('Old terms');
    expect(reads(`${LIST}?includeArchived=true`)).toBe(1);
  });

  it('offers Archive on a template in use and Restore on an archived one', async () => {
    render(<TemplatesPage />);
    fireEvent.click(screen.getByLabelText('Show archived'));
    await tableRow('Old terms');
    expect(rowOffers(await tableRow('MSA'))).toEqual(['Archive']);
    expect(rowOffers(await tableRow('Work order'))).toEqual(['Archive']);
    expect(rowOffers(await tableRow('Old terms'))).toEqual(['Restore']);
  });

  it('asks before it archives, sends the one named, and reads the list again', async () => {
    render(<TemplatesPage />);
    fireEvent.click(rowAction(await tableRow('Work order'), 'Archive'));
    const question = await screen.findByTestId('agreement-template-archive-confirm-dialog');
    await waitFor(() => expect(question).toHaveTextContent('Used on 3 quotes · 7 signed agreements'));
    expect(question).toHaveTextContent('Archive this agreement template?');
    expect(question).toHaveTextContent('“Work order” can no longer be added to quotes or sent for signature.');
    expect(requests()).toContain(`GET ${LIST}/t-2/usage`);
    fireEvent.click(screen.getByTestId('agreement-template-archive-confirm'));
    await waitFor(() => expect(reads(LIST)).toBe(2));
    expect(requests().filter((request) => request.startsWith('POST'))).toEqual([`POST ${LIST}/t-2/archive`]);
  });

  it('restores without a question and reads the list again', async () => {
    render(<TemplatesPage />);
    fireEvent.click(screen.getByLabelText('Show archived'));
    fireEvent.click(rowAction(await tableRow('Old terms'), 'Restore'));
    await waitFor(() => expect(reads(`${LIST}?includeArchived=true`)).toBe(2));
    expect(requests().filter((request) => request.startsWith('POST'))).toEqual([`POST ${LIST}/t-3/restore`]);
  });

  it('opens a template by its name, at the address every other link to it uses', async () => {
    render(<TemplatesPage />);
    const name = within(await tableRow('MSA')).getByRole('link', { name: 'MSA' });
    expect(name).toHaveAttribute('href', entityHref('agreementTemplate', 't-1'));
    fireEvent.click(name);
    expect(navigateTo).toHaveBeenCalledWith('/agreements/templates/t-1');
  });
});
