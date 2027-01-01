import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import '@/lib/i18n';

import ScriptProvenancePanel from './ScriptProvenancePanel';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import type { ScriptVersionDto } from '@breeze/shared';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

const claims = vi.hoisted(() => ({ current: { scope: 'partner' } }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: claims.current }),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const navigateToMock = vi.mocked(navigateTo);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const askedFor = (start: string) => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith(start)).map(([url]) => url);

const headVersion: ScriptVersionDto = {
  id: 'v1',
  version: 1,
  contentDigest: 'digest-1',
  changelog: null,
  createdAt: '2026-01-01T00:00:00Z',
  origin: 'ai_proposal',
  proposalId: 'p1',
  reviewId: 'r1',
  reviewedAt: '2026-01-01T00:05:00Z',
  approvedBy: 'user-1',
  approverName: 'Jane Doe',
  approvedAt: '2026-01-01T00:10:00Z',
  approvalMethod: 'direct_ui',
  reviewSummary: 'Targets one service',
  reviewRiskTier: 'low',
  reviewModel: 'gpt-6-astra',
  reviewEvidenceErased: false,
};

describe('ScriptProvenancePanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claims.current = { scope: 'partner' };
    useAuthStore.setState({ user: { id: 'me', name: 'Sam Own', canManagePartnerWide: true, permissions: [{ resource: 'users', action: 'read' }, { resource: 'approvals', action: 'decide' }] } } as never);
  });

  it('renders the head version origin, review summary and approver', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [headVersion] }));
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-origin')).toHaveTextContent('AI proposal');
    expect(screen.getByTestId('script-provenance-review-summary')).toHaveTextContent('Targets one service');
    expect(screen.getByTestId('script-provenance-approver')).toBeInTheDocument();
  });

  it('the link to the proposal says what it opens, and opens the page of that proposal', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [headVersion] }));
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByRole('link', { name: 'Open the proposal' })).toHaveAttribute('href', '/ai-script-proposals/p1');
  });

  it('says the evidence was erased instead of showing a broken link', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({ versions: [{ ...headVersion, reviewEvidenceErased: true, reviewSummary: null }] })
    );
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-erased')).toBeInTheDocument();
    expect(screen.queryByTestId('script-provenance-proposal-link')).not.toBeInTheDocument();
  });

  it('shows a Reviewed badge for an intact review at the head version', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [headVersion] }));
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-badge-reviewed')).toBeInTheDocument();
  });

  it('shows "Edited since review" when the head version is human with no review', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        versions: [
          { ...headVersion, id: 'v2', version: 2, origin: 'human', reviewId: null, reviewSummary: null, reviewEvidenceErased: false },
          headVersion,
        ],
      })
    );
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-edited-since-review')).toBeInTheDocument();
    expect(screen.queryByTestId('script-provenance-badge-reviewed')).not.toBeInTheDocument();
  });

  it('renders nothing intrusive for a plain human script with no history', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [] }));
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-empty')).toBeInTheDocument();
  });

  it('explains a never-reviewed AI proposal (Fleet Design apply, #5654) instead of implying an edit', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        versions: [
          {
            ...headVersion,
            reviewId: null,
            reviewedAt: null,
            reviewSummary: null,
            reviewRiskTier: null,
            reviewModel: null,
            proposalId: null
          }
        ]
      })
    );
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-not-reviewed')).toBeInTheDocument();
    expect(screen.getByTestId('script-provenance-approver')).toHaveTextContent('Jane Doe');
    expect(screen.queryByTestId('script-provenance-edited-since-review')).not.toBeInTheDocument();
    expect(screen.queryByTestId('script-provenance-badge-reviewed')).not.toBeInTheDocument();
  });

  it('redirects to login on a 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    render(<ScriptProvenancePanel scriptId="s1" />);
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it.each([
    ['a server fault', async () => makeJsonResponse({}, false, 500)],
    ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
    ['an answer without a list', async () => makeJsonResponse({})],
  ])('%s is said with a Retry that reads again, and claims no origin', async (_name, failure) => {
    fetchWithAuthMock.mockImplementationOnce(failure).mockResolvedValueOnce(makeJsonResponse({ versions: [headVersion] }));
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-failed')).toHaveTextContent('Failed to fetch script versions');
    expect(screen.queryByTestId('script-provenance-empty')).toBeNull();
    screen.getByTestId('script-provenance-failed-retry').click();
    expect(await screen.findByTestId('script-provenance-origin')).toHaveTextContent('AI proposal');
    expect(screen.queryByTestId('script-provenance-failed')).toBeNull();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 403));
    render(<ScriptProvenancePanel scriptId="s1" />);
    expect(await screen.findByTestId('script-provenance-failed')).toHaveTextContent(/access/i);
    expect(screen.queryByRole('button')).toBeNull();
  });

  describe('the person who approved it', () => {
    const answer = (versions: ScriptVersionDto[], user: () => Response = () => makeJsonResponse({ id: 'user-1', name: 'Robin Vale' })) =>
      fetchWithAuthMock.mockImplementation(async (url) => (String(url).startsWith('/users/') ? user() : makeJsonResponse({ versions })));
    const nameless = { ...headVersion, approverName: null };

    it('is named and linked to their account when the versions carry only the id', async () => {
      answer([nameless]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      expect(await screen.findByRole('link', { name: 'Robin Vale' })).toHaveAttribute('href', '/settings/users#user-1');
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/users/user-1');
      expect(screen.getByTestId('script-provenance-approver')).not.toHaveTextContent('user-1');
    });

    it('is the signed-in user without a question to the server', async () => {
      useAuthStore.setState({ user: { id: 'user-1', name: 'Sam Own', permissions: [{ resource: 'users', action: 'read' }] } } as never);
      answer([nameless]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      expect(await screen.findByTestId('script-provenance-approver')).toHaveTextContent('Sam Own');
      // Nothing says that they may open the list of users.
      expect(screen.queryByRole('link', { name: 'Sam Own' })).toBeNull();
      expect(askedFor('/users/')).toEqual([]);
    });

    it.each([
      ['without the right to see users', { canManagePartnerWide: true, permissions: [] }],
      ['for a partner user with only some of the organizations', { canManagePartnerWide: false, permissions: [{ resource: 'users', action: 'read' }] }],
      ['while it is not known that a partner user has all organizations', { permissions: [{ resource: 'users', action: 'read' }] }],
    ])('is not asked for, nor linked, %s', async (_name, user) => {
      useAuthStore.setState({ user: { id: 'me', ...user } } as never);
      answer([nameless]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      const line = await screen.findByTestId('script-provenance-approver');
      expect(line).toHaveTextContent('Name not available');
      expect(line).not.toHaveTextContent('user-1');
      expect(within(line).queryByRole('link')).toBeNull();
      expect(askedFor('/users/')).toEqual([]);
    });

    it('is asked for by a user of one organization who may see users', async () => {
      claims.current = { scope: 'organization' };
      useAuthStore.setState({ user: { id: 'me', canManagePartnerWide: false, permissions: [{ resource: 'users', action: 'read' }] } } as never);
      answer([nameless]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      expect(await screen.findByRole('link', { name: 'Robin Vale' })).toBeInTheDocument();
    });

    it('a name that came with the version is not linked for a person whom the account refuses', async () => {
      useAuthStore.setState({ user: { id: 'me', canManagePartnerWide: false, permissions: [{ resource: 'users', action: 'read' }] } } as never);
      answer([headVersion]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      expect(await screen.findByTestId('script-provenance-approver')).toHaveTextContent('Jane Doe');
      expect(screen.queryByRole('link', { name: 'Jane Doe' })).toBeNull();
    });

    it('never shows an id when the account cannot be read', async () => {
      answer([nameless], () => makeJsonResponse({ error: 'User not found' }, false, 404));
      render(<ScriptProvenancePanel scriptId="s1" />);
      await waitFor(() => expect(screen.getByTestId('script-provenance-approver')).toHaveTextContent('Name not available'));
      expect(screen.getByTestId('script-provenance-approver')).not.toHaveTextContent('user-1');
    });

    it.each([
      ['no answer', () => { throw new TypeError('Failed to fetch'); }],
      ['an answer that is not JSON', () => new Response('<html>', { status: 200 })],
      ['an empty answer', () => makeJsonResponse(null)],
      ['a server fault', () => makeJsonResponse({}, false, 500)],
    ])('%s for one name does not take the others away', async (_name, broken) => {
      const other = { ...nameless, id: 'v0', version: 0, approvedBy: 'user-2' };
      fetchWithAuthMock.mockImplementation(async (url) => {
        if (String(url) === '/users/user-2') return broken();
        return String(url).startsWith('/users/') ? makeJsonResponse({ id: 'user-1', name: 'Robin Vale' }) : makeJsonResponse({ versions: [nameless, other] });
      });
      render(<ScriptProvenancePanel scriptId="s1" />);
      fireEvent.click(await screen.findByTestId('script-versions-toggle'));
      expect(await screen.findByRole('link', { name: 'Robin Vale' })).toBeInTheDocument();
      expect(screen.getByTestId('script-version-row-0')).toHaveTextContent('Name not available');
    });

    it('the way it was approved is said in words, not in the code of the API', async () => {
      answer([{ ...headVersion, approvalMethod: 'four_eyes' }]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      expect(await screen.findByTestId('script-provenance-approver')).toHaveTextContent('approved by a second person');
      expect(screen.getByTestId('script-provenance-approver')).not.toHaveTextContent('four_eyes');
    });

    it('an approval without a person says how it came about, not "Unknown"', async () => {
      answer([{ ...headVersion, approverName: null, approvedBy: null, approvalMethod: 'unattended_reviewer_gated' }]);
      render(<ScriptProvenancePanel scriptId="s1" />);
      const line = await screen.findByTestId('script-provenance-approver');
      expect(line).toHaveTextContent('run unattended after an AI review');
      expect(line).not.toHaveTextContent('Unknown');
    });
  });

  describe('earlier versions', () => {
    const v = (version: number, over: Partial<ScriptVersionDto> = {}): ScriptVersionDto => ({
      ...headVersion, id: `v${version}`, version, contentDigest: `digest-${version}`, origin: 'human', proposalId: null,
      reviewId: null, reviewSummary: null, approvedBy: null, approverName: null, approvedAt: null, approvalMethod: null,
      createdAt: `2026-01-0${version}T00:00:00Z`, ...over,
    });

    it('are listed on demand with their number, date, origin and note', async () => {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [v(3), v(2, { changelog: 'Fix the path' }), v(1, { origin: 'imported' })] }));
      render(<ScriptProvenancePanel scriptId="s1" />);
      expect(await screen.findByTestId('script-version-current')).toHaveTextContent('Version 3');
      const button = screen.getByRole('button', { name: 'Show 2 earlier versions' });
      expect(button).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(button);
      const rows = screen.getAllByTestId(/^script-version-row-/);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent('Version 2');
      expect(rows[0]).toHaveTextContent('Fix the path');
      expect(rows[0]).toHaveTextContent('Human');
      expect(rows[0]).toHaveTextContent(/2026/);
      expect(rows[1]).toHaveTextContent('Imported');
      fireEvent.click(screen.getByRole('button', { name: 'Hide earlier versions' }));
      expect(screen.queryByTestId(/^script-version-row-/)).toBeNull();
    });

    it('say whether their text is that of the current version', async () => {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [v(3, { contentDigest: 'same' }), v(2), v(1, { contentDigest: 'same' })] }));
      render(<ScriptProvenancePanel scriptId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Show 2 earlier versions' }));
      expect(screen.getByTestId('script-version-row-2')).toHaveTextContent('Script text differs from the current version');
      expect(screen.getByTestId('script-version-row-1')).toHaveTextContent('Same script text as the current version');
    });

    it('name who approved each one, and link its proposal', async () => {
      fetchWithAuthMock.mockImplementation(async (url) => (String(url).startsWith('/users/')
        ? makeJsonResponse({ id: 'user-1', name: 'Robin Vale' })
        : makeJsonResponse({ versions: [v(2), { ...headVersion, approverName: null }] })));
      render(<ScriptProvenancePanel scriptId="s1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Show 1 earlier version' }));
      const row = screen.getByTestId('script-version-row-1');
      expect(await within(row).findByRole('link', { name: 'Robin Vale' })).toBeInTheDocument();
      expect(await within(row).findByRole('link', { name: 'Open the proposal' })).toHaveAttribute('href', '/ai-script-proposals/p1');
    });

    it('do not repeat the note that the server writes for a proposal, with its ids', async () => {
      const promoted = v(1, { origin: 'ai_proposal', proposalId: 'p-77', changelog: 'Saved from AI proposal p-77 without a passing AI review, signed by user user-1' });
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [v(2), promoted] }));
      render(<ScriptProvenancePanel scriptId="s1" />);
      fireEvent.click(await screen.findByTestId('script-versions-toggle'));
      const row = screen.getByTestId('script-version-row-1');
      expect(row).not.toHaveTextContent('p-77');
      expect(row).not.toHaveTextContent('user-1');
      expect(row).toHaveTextContent('Not reviewed');
    });

    describe('the link to the proposal', () => {
      const proposal = (answer: () => Response) => fetchWithAuthMock.mockImplementation(async (url) =>
        (String(url).startsWith('/ai/script-proposals/') ? answer() : makeJsonResponse({ versions: [headVersion] })));
      const settled = async () => { await screen.findByTestId('script-provenance-approver'); await waitFor(() => expect(askedFor('/ai/script-proposals/')).toEqual(['/ai/script-proposals/p1'])); await act(async () => {}); };
      const link = () => screen.queryByRole('link', { name: 'Open the proposal' });

      it('is there for the person who asked for it, who may not decide on approvals', async () => {
        useAuthStore.setState({ user: { id: 'me', permissions: [] } } as never);
        proposal(() => makeJsonResponse({ proposal: { id: 'p1' } }));
        render(<ScriptProvenancePanel scriptId="s1" />);
        await settled();
        expect(link()).toHaveAttribute('href', '/ai-script-proposals/p1');
      });

      it.each([403, 404])('is not there when the proposal answers %s, also for a person who decides on approvals', async (status) => {
        proposal(() => makeJsonResponse({}, false, status));
        render(<ScriptProvenancePanel scriptId="s1" />);
        await settled();
        expect(link()).toBeNull();
      });

      it.each([[true, [{ resource: 'approvals', action: 'decide' }]], [false, []]])('without an answer it goes by the right to decide: %s', async (shown, permissions) => {
        useAuthStore.setState({ user: { id: 'me', permissions } } as never);
        proposal(() => { throw new TypeError('Failed to fetch'); });
        render(<ScriptProvenancePanel scriptId="s1" />);
        await settled();
        expect(link() !== null).toBe(shown);
      });
    });

    it('are not offered when there is only one version', async () => {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ versions: [v(1)] }));
      render(<ScriptProvenancePanel scriptId="s1" />);
      await screen.findByTestId('script-version-current');
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('are read again after a save on the page', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ versions: [v(1)] })).mockResolvedValueOnce(makeJsonResponse({ versions: [v(2), v(1)] }));
      const { rerender } = render(<ScriptProvenancePanel scriptId="s1" saves={0} />);
      expect(await screen.findByTestId('script-version-current')).toHaveTextContent('Version 1');
      rerender(<ScriptProvenancePanel scriptId="s1" saves={1} />);
      await waitFor(() => expect(screen.getByTestId('script-version-current')).toHaveTextContent('Version 2'));
    });
  });
});
