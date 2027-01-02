import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';

/**
 * What the signed agreements and the requests for a signature ask for, offer
 * and say, on the three pages that show them. Written against the page before
 * it took the shared list; the list changes none of it.
 */
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth }));

import { useAuthStore } from '../../stores/auth';
import ContractAgreementsSection from '../contracts/ContractAgreementsSection';
import SignedAgreementsPage from './SignedAgreementsPage';

const DOCS = '/contracts/contract-documents';
const REQUESTS = '/contracts/agreement-requests';
const doc = (id: string, templateName: string, over: Record<string, unknown> = {}) => ({
  id, orgId: 'org-1', contractId: null, contractName: null, quoteId: null, quoteNumber: null, templateId: 't-1', templateVersionId: 'v-1',
  templateName, templateVersionNumber: 2, signerName: 'Signer One', signerEmail: null, signedAt: '2026-06-15T12:00:00Z',
  acceptanceOrigin: 'customer', acceptanceMethod: 'typed-signature', acceptanceReference: null, evidenceAvailable: true,
  sourceKind: 'request', agreementRequestId: null, mime: 'application/pdf', byteSize: 1, sha256: 'a', createdAt: '2026-06-15T12:00:00Z', ...over,
});
const request = (id: string, templateName: string, status: string) => ({
  id, orgId: 'org-1', status, templateId: 't-1', templateVersionId: 'v-1', contractId: null, label: 'Renewal', coverMessage: null,
  variableValues: {}, expiresAt: null, sentAt: status === 'draft' ? null : '2026-11-01T12:00:00Z', firstViewedAt: null, signedAt: null,
  declinedAt: null, voidedAt: null, expiredAt: null, declineReason: null, voidReason: null, reminderCount: 0,
  createdAt: '2026-11-01T12:00:00Z', templateName, templateVersionNumber: 2, signedAgreementId: null, recipients: ['a@acme.test', 'b@acme.test'],
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const requests = () => fetchWithAuth.mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`);
const listReads = () => requests().filter((r) => r.startsWith(`GET ${DOCS}?`) || r.startsWith(`GET ${REQUESTS}?`)).map((r) => r.slice(4));
const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never, preferencesUnread: false, tokens: { accessToken: 'token' } as never,
});
const at = (path: string) => window.history.replaceState(null, '', path);

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  at('/agreements/signed');
  signIn('*:*');
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return json({ data: { emailed: true, recipients: ['a@acme.test'] } });
    if (url.startsWith('/orgs/organizations')) return json({ data: [{ id: 'org-1', name: 'Acme' }] });
    if (url.startsWith(DOCS)) return json({ data: [doc('d-1', 'MSA'), doc('d-2', 'Work order', { contractId: 'c-1', contractName: 'Support' })] });
    if (url.startsWith(REQUESTS)) {
      return json({ data: url.includes('closed') ? [request('r-4', 'Old', 'voided')] : [request('r-1', 'NDA', 'sent'), request('r-2', 'DPA', 'viewed'), request('r-3', 'SLA', 'draft')] });
    }
    return json({ data: [] });
  });
});

describe('signed agreements: requests, actions and links', () => {
  it.each([
    ['/agreements/signed', 'MSA — v2', `${DOCS}?linked=all`],
    ['/agreements/signed#unlinked=1', 'MSA — v2', `${DOCS}?linked=unlinked`],
    ['/agreements/signed#status=pending', 'NDA — v2', `${REQUESTS}?status=pending`],
    ['/agreements/signed#status=closed', 'Old — v2', `${REQUESTS}?status=closed`],
    ['/agreements/signed#status=pending&unlinked=1', 'NDA — v2', `${REQUESTS}?status=pending`],
  ])('a link to %s shows what it says', async (address, name, read) => {
    at(address);
    render(<SignedAgreementsPage />);
    await tableRow(name);
    expect(listReads().at(-1)).toBe(read);
  });

  it('reads one organization in its record, by the keys of that list only', async () => {
    at('/organizations/org-1#billing&agreements.status=pending&status=closed');
    render(<SignedAgreementsPage lockedOrgId="org-1" />);
    await tableRow('NDA — v2');
    expect(listReads()).toHaveLength(1);
    expect(listReads()[0]).toContain('status=pending');
    expect(listReads()[0]).toContain('orgId=org-1');
  });

  it('reads one contract on the page of the contract, whatever the address says', async () => {
    at('/contracts/c-1#status=pending');
    render(<ContractAgreementsSection contractId="c-1" />);
    await tableRow('MSA — v2');
    expect(listReads()).toEqual([`${DOCS}?contractId=c-1`]);
    fireEvent.click(screen.getByTestId('agreements-status-closed'));
    await tableRow('Old — v2');
    expect(listReads()[1]).toContain('contractId=c-1');
    expect(window.location.hash).toContain('status=pending');
  });

  it('offers both copies of an agreement, and the link to a contract while it has none', async () => {
    render(<SignedAgreementsPage />);
    expect(rowOffers(await tableRow('MSA — v2'))).toEqual(['Download PDF', 'Original', 'Link to contract']);
    expect(rowOffers(await tableRow('Work order — v2'))).toEqual(['Download PDF', 'Original']);
    // Nothing of a file is asked for before the press.
    expect(requests().some((r) => r.includes('/pdf'))).toBe(false);
  });

  it('asks for one copy at the press', async () => {
    render(<SignedAgreementsPage />);
    fireEvent.click(rowAction(await tableRow('MSA — v2'), 'Original'));
    await waitFor(() => expect(requests().filter((r) => r.includes('/pdf'))).toEqual([`GET ${DOCS}/d-1/pdf?copy=original`]));
  });

  it('names the template, the contract and the organization of a row, each with a link', async () => {
    render(<SignedAgreementsPage />);
    const row = within(await tableRow('Work order — v2'));
    expect(row.getByRole('link', { name: 'Work order — v2' })).toHaveAttribute('href', '/agreements/templates/t-1');
    expect(row.getByRole('link', { name: 'Support' })).toHaveAttribute('href', '/contracts/c-1');
    expect(await row.findByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
  });
});

describe('requests for a signature: requests, actions and questions', () => {
  beforeEach(() => at('/agreements/signed#status=pending'));

  it('offers each action on the requests it fits, to who may do it', async () => {
    const all = render(<SignedAgreementsPage />);
    expect(rowOffers(await tableRow('NDA — v2'))).toEqual(['Remind', 'Copy link', 'Void']);
    expect(rowOffers(await tableRow('DPA — v2'))).toEqual(['Remind', 'Copy link', 'Void']);
    expect(rowOffers(await tableRow('SLA — v2'))).toEqual(['Delete draft']);
    all.unmount();
    signIn('agreements:read', 'agreements:write');
    const writer = render(<SignedAgreementsPage />);
    expect(rowOffers(await tableRow('NDA — v2'))).toEqual([]);
    expect(rowOffers(await tableRow('SLA — v2'))).toEqual(['Delete draft']);
    writer.unmount();
    signIn('agreements:read', 'agreements:send');
    render(<SignedAgreementsPage />);
    expect(rowOffers(await tableRow('NDA — v2'))).toEqual(['Remind', 'Copy link', 'Void']);
    expect(rowOffers(await tableRow('SLA — v2'))).toEqual([]);
  });

  it('names the request and its recipients before it mails them', async () => {
    render(<SignedAgreementsPage />);
    fireEvent.click(rowAction(await tableRow('NDA — v2'), 'Remind'));
    const question = await screen.findByTestId('agreement-request-remind-question');
    expect(question).toHaveTextContent('Send a reminder?');
    expect(question).toHaveTextContent('These people are emailed now, with a link to sign “NDA — v2”:');
    expect(question).toHaveTextContent('a@acme.test');
    expect(question).toHaveTextContent('b@acme.test');
    fireEvent.click(screen.getByTestId('agreement-request-remind-confirm'));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    expect(requests()).toContain(`POST ${REQUESTS}/r-1/remind`);
  });

  it('asks for a signing link only when it is pressed', async () => {
    render(<SignedAgreementsPage />);
    const row = await tableRow('NDA — v2');
    expect(requests().some((r) => r.endsWith('/link'))).toBe(false);
    fireEvent.click(rowAction(row, 'Copy link'));
    await waitFor(() => expect(requests().filter((r) => r.endsWith('/link'))).toEqual([`GET ${REQUESTS}/r-1/link`]));
  });

  it('asks before it voids a request or deletes a draft', async () => {
    render(<SignedAgreementsPage />);
    fireEvent.click(rowAction(await tableRow('NDA — v2'), 'Void'));
    const question = await screen.findByTestId('agreement-request-void-dialog');
    expect(question).toHaveTextContent('Void this agreement request?');
    expect(question).toHaveTextContent('The signing link stops working and the recipients can no longer sign this agreement.');
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(rowAction(await tableRow('SLA — v2'), 'Delete draft'));
    expect(await screen.findByTestId('agreement-request-delete-question'))
      .toHaveTextContent('The agreement request for “SLA — v2” is deleted. It was not sent. This cannot be undone.');
    fireEvent.click(screen.getByTestId('agreement-request-delete-confirm'));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    expect(requests().filter((r) => !r.startsWith('GET'))).toEqual([`DELETE ${REQUESTS}/r-3`]);
  });

  it('offers nothing on a request that is closed', async () => {
    at('/agreements/signed#status=closed');
    render(<SignedAgreementsPage />);
    expect(rowOffers(await tableRow('Old — v2'))).toEqual([]);
  });
});
