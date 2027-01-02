import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

/** Page 2 of a filtered list: a reload, a copied link and Back show it again. */
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth }));
vi.mock('./RecordSignedAgreementDialog', () => ({
  default: (p: { open: boolean; onRecorded: () => void }) => (p.open ? <button type="button" data-testid="stub-recorded" onClick={p.onRecorded} /> : null),
}));

import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useAuthStore } from '../../stores/auth';
import SignedAgreementsPage from './SignedAgreementsPage';
import TemplatesPage from './TemplatesPage';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const many = <T,>(make: (n: number) => T): T[] => Array.from({ length: 60 }, (_, i) => make(i + 1));
const at = (path: string) => window.history.replaceState(window.history.state, '', path);
/** As the browser gets it: drawn by the server, then taken over. */
const hydrate = (page: ReactElement) => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  container.innerHTML = renderToString(page);
  return render(page, { container, hydrate: true });
};
/** The names in the table that start with `word`. */
const shown = async (word: string): Promise<string[]> => {
  const table = await screen.findByRole('table');
  return within(table).getAllByRole('link', { name: new RegExp(`^${word} \\d`) }).map((link) => link.textContent ?? '');
};
const pageTwo = async (word: string) => waitFor(async () => {
  const names = await shown(word);
  expect(names).toHaveLength(10);
  expect(names[0]).toMatch(new RegExp(`^${word} 51`));
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false, tokens: { accessToken: 'token' } as never,
  });
  fetchWithAuth.mockImplementation(async (url: string) => {
    const word = url.includes('linked=unlinked') ? 'Loose' : url.includes('status=closed') ? 'Closed' : url.includes('status=pending') ? 'Waiting' : 'Signed';
    if (url.startsWith('/contracts/contract-documents')) {
      return json({ data: many((n) => ({
        id: `${word}-${n}`, orgId: 'org-1', contractId: null, contractName: null, quoteId: null, quoteNumber: null, templateId: 't-1', templateName: `${word} ${n}`,
        templateVersionNumber: 1, signerName: 'S', signedAt: '2026-06-15T12:00:00Z', acceptanceOrigin: 'customer', evidenceAvailable: true, sourceKind: 'request',
      })) });
    }
    if (url.startsWith('/contracts/agreement-requests')) {
      return json({ data: many((n) => ({
        id: `${word}-${n}`, orgId: 'org-1', status: word === 'Closed' ? 'voided' : 'sent', templateId: 't-1', label: null, sentAt: null, expiresAt: null,
        reminderCount: 0, templateName: `${word} ${n}`, templateVersionNumber: 1, recipients: [],
      })) });
    }
    if (url.includes('templates')) {
      return json({ data: many((n) => ({
        id: `t-${n}`, ownerScope: 'partner', orgId: null, partnerId: 'p1', name: `Template ${n}`, description: null,
        status: n % 2 ? 'active' : 'archived', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', latestVersion: null,
      })) });
    }
    return json({ data: [] });
  });
});

describe('page 2 of a filtered list', () => {
  it.each([
    ['/agreements/templates#archived=1&page=2', () => <TemplatesPage />, 'Template'],
    ['/agreements/signed#unlinked=1&page=2', () => <SignedAgreementsPage />, 'Loose'],
    ['/agreements/signed#status=closed&page=2', () => <SignedAgreementsPage />, 'Closed'],
  ])('stays over a reload of %s', async (address, page, word) => {
    at(address);
    hydrate(page());
    await pageTwo(word);
    expect(window.location.hash).toContain('page=2');
  });

  it.each([
    ['/agreements/signed#page=2', 'Signed', 'signed-agreements-unlinked-filter', 'Loose'],
    ['/agreements/signed#status=pending&page=2', 'Waiting', 'agreements-status-closed', 'Closed'],
  ])('Back to %s shows it again', async (address, word, press, other) => {
    at(address);
    render(<SignedAgreementsPage />);
    await pageTwo(word);
    fireEvent.click(screen.getByTestId(press));
    await waitFor(async () => expect((await shown(other))[0]).toMatch(new RegExp(`^${other} 1 `)));
    expect(window.location.hash).not.toContain('page=');
    act(() => window.history.back());
    await pageTwo(word);
    expect(window.location.hash).toContain('page=2');
  });

  it('another filter starts at page 1', async () => {
    at('/agreements/templates#page=2');
    render(<TemplatesPage />);
    await pageTwo('Template');
    fireEvent.click(screen.getByTestId('contract-templates-include-archived'));
    await waitFor(async () => expect((await shown('Template'))[0]).toBe('Template 1'));
    expect(window.location.hash).toContain('archived=1');
    expect(window.location.hash).not.toContain('page=');
  });
});

it('an agreement that was just recorded is not hidden by the search or the page from before', async () => {
  at('/agreements/signed#q=Signed%205&sort=template.asc');
  render(<SignedAgreementsPage />);
  await waitFor(async () => expect(await shown('Signed')).toHaveLength(11));
  fireEvent.click(screen.getByTestId('agreements-record-open'));
  fireEvent.click(await screen.findByTestId('stub-recorded'));
  await waitFor(async () => expect(await shown('Signed')).toHaveLength(50));
  expect(window.location.hash).not.toContain('q=');
  expect(window.location.hash).toContain('sort=template.asc');
});

it.each([
  ['/agreements/templates', () => <TemplatesPage />, 'Template'],
  ['/agreements/signed', () => <SignedAgreementsPage />, 'Signed'],
  ['/agreements/signed#status=pending', () => <SignedAgreementsPage />, 'Waiting'],
])('%s is searched, and offers no filter that has nothing to choose', async (address, page, word) => {
  at(address);
  render(page());
  expect(await shown(word)).not.toHaveLength(0);
  expect(screen.queryByRole('button', { name: /add filter/i })).toBeNull();
});

describe('a switch of the organization', () => {
  it.each([
    ['#status=pending&page=2&q=Waiting&sort=template.asc', 'status=pending'],
    ['#status=closed', 'status=closed'],
    ['#unlinked=1&page=2', null],
    ['#status=other', null],
    ['', null],
  ])('keeps the view of %s and nothing of the former list', async (hash, kept) => {
    at(`/agreements/signed${hash}`);
    const page = render(<SignedAgreementsPage />);
    await screen.findByRole('table');
    expect(orgSwitchKeptHash()).toBe(kept);
    page.unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it.each([
    ['an organization', { lockedOrgId: 'org-1' }, '#billing&agreements.status=pending'],
    ['a contract', { lockedContractId: 'contract-1' }, '#status=pending'],
  ])('is left to the page around the list of %s', async (_of, locked, hash) => {
    at(`/somewhere${hash}`);
    render(<SignedAgreementsPage {...locked} />);
    await screen.findByRole('table');
    expect(orgSwitchKeptHash()).toBeNull();
  });
});
