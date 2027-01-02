import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { i18n, loadLocale } from '@/lib/i18n';
import ExtensionPageHost from './ExtensionPageHost';

const findExtensionPage = vi.fn();
vi.mock('@/lib/extensions/registry', () => ({
  findExtensionPage: (...a: unknown[]) => findExtensionPage(...a),
}));

// ExtensionPageHost's own job is resolving the page + building the context
// contract; the element-mounting/error-boundary machinery is
// ExtensionElementHost's responsibility and has its own dedicated tests.
// Stub it here so these tests assert exactly the props it was handed.
vi.mock('./ExtensionElementHost', () => ({
  default: (props: Record<string, unknown>) => (
    <div data-testid="extension-element-host-stub" data-props={JSON.stringify(props)} />
  ),
}));

interface OrgScopeStub {
  ready: boolean;
  status: 'loading' | 'error' | 'empty' | 'resolved';
  scope: 'all' | 'org' | null;
  orgId: string | null;
  org: null;
  error: string | null;
}

let orgScope: OrgScopeStub = {
  ready: true,
  status: 'resolved',
  scope: 'org',
  orgId: 'org-1',
  org: null,
  error: null,
};

vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => orgScope,
  getOrgScope: () => orgScope,
}));

// OrgRequiredGate itself pulls the org list off this store for its
// fleet-view quick-pick UI — mock it so the gate never touches real state.
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: unknown[] }) => unknown) =>
    selector({ organizations: [] }),
}));

function resolvedOrgScope(orgId = 'org-1'): OrgScopeStub {
  return { ready: true, status: 'resolved', scope: 'org', orgId, org: null, error: null };
}

beforeEach(() => {
  findExtensionPage.mockReset();
  orgScope = resolvedOrgScope();
});

describe('ExtensionPageHost', () => {
  it('resolves the page and passes the ExtensionPageContextV1 contract down, sourcing organizationId from useOrgScope', async () => {
    findExtensionPage.mockResolvedValue({
      extension: {
        name: 'demo',
        version: '1.0.0',
        digest: 'abc123',
        moduleUrl: '/api/v1/extensions/assets/demo/abc123/index.js',
        pages: [],
        navigation: [],
        slots: [],
      },
      page: { id: 'main', path: '/dashboard', element: 'demo-dashboard' },
    });

    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);

    expect(await screen.findByTestId('extension-element-host-stub')).toBeInTheDocument();
    expect(findExtensionPage).toHaveBeenCalledWith('demo', '/dashboard');

    const props = JSON.parse(screen.getByTestId('extension-element-host-stub').dataset.props!);
    expect(props).toEqual({
      extensionName: 'demo',
      moduleUrl: '/api/v1/extensions/assets/demo/abc123/index.js',
      elementName: 'demo-dashboard',
      context: {
        contractVersion: 1,
        extensionName: 'demo',
        path: '/dashboard',
        organizationId: 'org-1',
      },
    });
  });

  it('renders the standard not-found state when the page is absent', async () => {
    findExtensionPage.mockResolvedValue(null);
    render(<ExtensionPageHost extensionName="demo" path="/missing" />);
    expect(await screen.findByTestId('extension-page-not-found')).toBeInTheDocument();
  });

  it('renders not-found (never the stale element) when the extension is disabled after navigation', async () => {
    // First mount: page resolves fine.
    findExtensionPage.mockResolvedValueOnce({
      extension: {
        name: 'demo', version: '1.0.0', digest: 'abc123',
        moduleUrl: '/api/v1/extensions/assets/demo/abc123/index.js',
        pages: [], navigation: [], slots: [],
      },
      page: { id: 'main', path: '/dashboard', element: 'demo-dashboard' },
    });
    const { unmount } = render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    expect(await screen.findByTestId('extension-element-host-stub')).toBeInTheDocument();
    unmount();

    // A later navigation (fresh mount — Astro islands remount on navigation,
    // they don't rerender in place) re-resolves and finds the extension was
    // disabled server-side in the meantime.
    findExtensionPage.mockResolvedValueOnce(null);
    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    expect(await screen.findByTestId('extension-page-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('extension-element-host-stub')).not.toBeInTheDocument();
  });

  it('renders the org-required prompt instead of resolving a page when scope is fleet-wide (no org)', async () => {
    orgScope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    expect(await screen.findByTestId('org-required-state')).toBeInTheDocument();
    expect(findExtensionPage).not.toHaveBeenCalled();
  });

  it('shows a loading skeleton before the registry lookup resolves', async () => {
    let resolvePage!: (v: unknown) => void;
    findExtensionPage.mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));
    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    expect(await screen.findByTestId('extension-page-skeleton')).toBeInTheDocument();
    resolvePage(null);
    await waitFor(() => expect(screen.getByTestId('extension-page-not-found')).toBeInTheDocument());
  });
});

describe('ExtensionPageHost maturity banner', () => {
  const resolved = (name: string, path: string) => ({
    extension: { name, version: '1.0.0', digest: 'abc', moduleUrl: `/x/${name}.js`, pages: [], navigation: [], slots: [] },
    page: { id: 'p', path, element: `${name}-page` },
  });

  it.each(['/sources', '/dashboard'])('shows the knowledge_sources banner above workspace %s', async (path) => {
    findExtensionPage.mockResolvedValue(resolved('workspace', path));
    render(<ExtensionPageHost extensionName="workspace" path={path} />);
    const element = await screen.findByTestId('extension-element-host-stub');
    const banner = screen.getByTestId('maturity-badge-knowledge_sources');
    expect(banner).toHaveAttribute('data-variant', 'banner');
    expect(banner.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['workspace', '/settings'],
    ['demo', '/dashboard'],
    ['demo', '/sources'],
  ])('shows no banner on %s%s', async (name, path) => {
    findExtensionPage.mockResolvedValue(resolved(name, path));
    render(<ExtensionPageHost extensionName={name} path={path} />);
    await screen.findByTestId('extension-element-host-stub');
    expect(screen.queryByTestId(/^maturity-badge-/)).toBeNull();
  });

  it('shows no banner when the workspace page is not found', async () => {
    findExtensionPage.mockResolvedValue(null);
    render(<ExtensionPageHost extensionName="workspace" path="/sources" />);
    await screen.findByTestId('extension-page-not-found');
    expect(screen.queryByTestId(/^maturity-badge-/)).toBeNull();
  });

  it.each([
    ['a server error', Object.assign(new Error('registry request failed'), { status: 500 })],
    ['a lost connection', new TypeError('Failed to fetch')],
    ['an answer Breeze cannot read', new Error('unexpected shape')],
  ])('%s is an error with Retry, not "Page not found"', async (_name, failure) => {
    findExtensionPage.mockRejectedValueOnce(failure);
    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    const retry = await screen.findByTestId('extension-page-error-retry');
    expect(screen.queryByTestId('extension-page-not-found')).toBeNull();

    findExtensionPage.mockResolvedValueOnce(null);
    fireEvent.click(retry);
    expect(await screen.findByTestId('extension-page-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('extension-page-error')).toBeNull();
  });

  it('an ended session is left to the sign-in redirect', async () => {
    findExtensionPage.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));
    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    await Promise.resolve();
    await waitFor(() => expect(findExtensionPage).toHaveBeenCalled());
    expect(screen.queryByTestId('extension-page-not-found')).toBeNull();
    expect(screen.queryByTestId('extension-page-error')).toBeNull();
  });
});

describe('ExtensionPageHost in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says that the page was not found', async () => {
    findExtensionPage.mockResolvedValue(null);
    render(<ExtensionPageHost extensionName="demo" path="/missing" />);
    expect(await screen.findByRole('heading', { name: 'Seite nicht gefunden' })).toBeInTheDocument();
    expect(screen.getByText('Diese Seite der Erweiterung gibt es nicht, oder die Erweiterung ist nicht aktiviert.')).toBeInTheDocument();
  });

  it('says why an organization has to be chosen', async () => {
    orgScope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
    render(<ExtensionPageHost extensionName="demo" path="/dashboard" />);
    expect(await screen.findByText('Diese Seite der Erweiterung bezieht sich auf eine einzelne Organisation.')).toBeInTheDocument();
  });
});
