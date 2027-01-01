import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useEdrReadiness, firstGap } from './useEdrReadiness';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const scope = vi.hoisted(() => ({ now: 'partner' }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: scope.now, orgId: null, partnerId: null }) }));

const jsonResponse = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function HuntressProbe() {
  const r = useEdrReadiness(['huntress']).huntress;
  return (
    <div>
      <span data-testid="status">{r.status}</span>
      <span data-testid="orgs">{r.mappedOrgCount ?? -1}</span>
      <span data-testid="gap">{firstGap(r)?.key ?? 'none'}</span>
    </div>
  );
}

function S1Probe({ versions }: { versions: number }) {
  const r = useEdrReadiness(['sentinelone'], { s1VersionCount: versions }).sentinelone;
  return (
    <div>
      <span data-testid="status">{r.status}</span>
      <span data-testid="gap">{firstGap(r)?.key ?? 'none'}</span>
      <span data-testid="checks">{r.checks.map((c) => c.key).join(',')}</span>
    </div>
  );
}

describe('useEdrReadiness (huntress)', () => {
  beforeEach(() => fetchMock.mockReset());

  /** Two answers: the connection, and the vendor organizations with the organization each is mapped to. */
  const huntress = (integration: unknown, orgs: Response | Array<string | null>) =>
    fetchMock.mockImplementation(async (url) =>
      url === '/huntress/integration'
        ? jsonResponse({ data: integration })
        : Array.isArray(orgs)
          ? jsonResponse({ data: orgs.map((mappedOrgId, i) => ({ huntressOrgId: `h-${i}`, mappedOrgId })) })
          : orgs);

  it('counts the organizations that are mapped, not those the last sync found', async () => {
    // Four vendor organizations, two of them on the same organization, one unmapped.
    huntress({ isActive: true, hasAccountKey: true, lastSyncOrgs: 9 }, ['org-a', 'org-a', 'org-b', null]);
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    expect(screen.getByTestId('orgs')).toHaveTextContent('2');
    expect(screen.getByTestId('gap')).toHaveTextContent('none');
    expect(fetchMock).toHaveBeenCalledWith('/huntress/organizations', { orgIdOverride: null });
  });

  it('is ready for an organization user, who sees the connection only when the organization is mapped', async () => {
    scope.now = 'organization';
    try {
      huntress({ isActive: true, hasAccountKey: true }, jsonResponse({ error: 'Forbidden' }, false));
      render(<HuntressProbe />);
      await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
      // That list answers the partner only.
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/huntress/integration']);
    } finally {
      scope.now = 'partner';
    }
  });

  it('is not ready while the sync found organizations and none is mapped', async () => {
    huntress({ isActive: true, hasAccountKey: true, lastSyncOrgs: 3 }, [null, null, null]);
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('orgsMapped');
    expect(screen.getByTestId('orgs')).toHaveTextContent('0');
  });

  it('reports incomplete with the account-key gap first', async () => {
    huntress({ isActive: true, hasAccountKey: false, lastSyncOrgs: 3 }, ['org-a']);
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('accountKey');
  });

  it('says that it does not know when the mapped organizations cannot be read', async () => {
    huntress({ isActive: true, hasAccountKey: true, lastSyncOrgs: 3 }, jsonResponse({}, false));
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('unknown'));
    expect(screen.getByTestId('orgs')).toHaveTextContent('-1');
  });

  it('still names the missing account key when the mapped organizations cannot be read', async () => {
    huntress({ isActive: true, hasAccountKey: false, lastSyncOrgs: 3 }, jsonResponse({}, false));
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('accountKey');
    expect(screen.getByTestId('orgs')).toHaveTextContent('-1');
  });

  it('the way to the setup opens the Huntress tab', async () => {
    huntress({ isActive: true, hasAccountKey: false }, [null]);
    const Links = () => <p data-testid="links">{useEdrReadiness(['huntress']).huntress.checks.map((c) => c.fixHref).join(' ')}</p>;
    render(<Links />);
    await waitFor(() => expect(screen.getByTestId('links')).toHaveTextContent('/integrations#huntress /integrations#huntress /integrations#huntress'));
  });

  it('reports incomplete/disconnected when data is null', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: null }));
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('connected');
  });

  it('reports unknown when the fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, false));
    render(<HuntressProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('unknown'));
  });
});

describe('useEdrReadiness (sentinelone)', () => {
  beforeEach(() => fetchMock.mockReset());

  it('is ready when connected and the installer is uploaded (no site-token check available)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: true } })); // /s1/integration
    render(<S1Probe versions={1} />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    // Only the two provable checks — no invented site-token check.
    expect(screen.getByTestId('checks')).toHaveTextContent('connected,installerUploaded');
  });

  it('flags the installer-upload gap when no version is uploaded', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: true } }));
    render(<S1Probe versions={0} />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('installerUploaded');
  });

  it('adds a third site-token check when the endpoint surfaces hasSiteToken', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: true, hasSiteToken: true } }));
    render(<S1Probe versions={1} />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    expect(screen.getByTestId('checks')).toHaveTextContent('connected,installerUploaded,siteToken');
  });

  it('flags the site-token gap when hasSiteToken is false', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: true, hasSiteToken: false } }));
    render(<S1Probe versions={1} />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('siteToken');
  });

  it('flags the connected gap when the S1 integration is inactive', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: false } }));
    render(<S1Probe versions={1} />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('incomplete'));
    expect(screen.getByTestId('gap')).toHaveTextContent('connected');
  });

  it('degrades to unknown when the status fetch fails but an installer exists', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, false));
    render(<S1Probe versions={1} />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('unknown'));
  });
});
