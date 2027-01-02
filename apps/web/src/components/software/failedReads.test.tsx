import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// What the software pages say when a read fails: never the empty text, a zero
// or the rows of something else.

const h = vi.hoisted(() => ({
  scope: {} as Record<string, unknown>,
  fleet: { eligible: false, active: false } as { eligible: boolean; active: boolean; pending?: boolean },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({
    user: { canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] },
    tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.s` },
  }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DetectionRulesEditor', () => ({ default: () => null }));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => h.fleet }));
vi.mock('../../hooks/useOrgScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useOrgScope')>()),
  useOrgScope: () => h.scope,
}));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import BuiltinPackagesPanel from './BuiltinPackagesPanel';
import DeploymentList from './DeploymentList';
import DeploymentSummaryCards from './DeploymentSummaryCards';
import RemediateConfirmDialog from './RemediateConfirmDialog';
import SoftwareVersionManager from './SoftwareVersionManager';

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, statusText: String(status), json: async () => body, text: async () => JSON.stringify(body), headers: new Headers({ 'content-type': 'application/json' }) }) as unknown as Response;

const oneOrg = (orgId: string) => ({ ready: true, status: 'resolved', scope: 'org', orgId, org: { id: orgId, name: orgId }, error: null });
const allOrgs = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
const ORGS = [{ id: 'org-1', name: 'One' }, { id: 'org-2', name: 'Two' }];

type Answer = () => Promise<Response>;
const FAULTS: Array<[string, Answer]> = [
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a server fault', () => Promise.resolve(res({ error: 'boom' }, 500))],
];
const refused: Answer = () => Promise.resolve(res({ error: 'Permission denied' }, 403));

/** Answers `url` with `answer`, everything else with an empty list. */
function serve(url: string | RegExp, answer: () => Promise<Response>) {
  fetchMock.mockImplementation((asked: string) =>
    (typeof url === 'string' ? asked === url : url.test(asked)) ? answer() : Promise.resolve(res({ data: [] })));
}
const readsOf = (url: string | RegExp) =>
  fetchMock.mock.calls.filter(([asked]) => (typeof url === 'string' ? asked === url : url.test(String(asked)))).length;

beforeEach(() => {
  fetchMock.mockReset();
  h.scope = oneOrg('org-1');
  h.fleet = { eligible: false, active: false };
  useOrgStore.setState({ organizations: ORGS, organizationsLoaded: true, organizationsFailure: null } as never);
});

const version = (id: string, number: string) => ({
  id, version: number, releaseDate: '2026-01-01T00:00:00Z', architecture: 'x64', fileType: 'msi', isLatest: true,
  downloadUrl: 'https://dl.example.com/app.msi', supportedOs: ['windows'],
});

describe('SoftwareVersionManager', () => {
  const VERSIONS = '/software/catalog/cat-1/versions';

  it.each(FAULTS)('%s is an error with Retry, not "No versions found."', async (_name, failure) => {
    let answer = failure;
    serve(VERSIONS, () => answer());
    render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    expect(await screen.findByTestId('software-versions-failed')).toBeInTheDocument();
    expect(screen.queryByText('No versions found.')).toBeNull();
    answer = () => Promise.resolve(res({ data: [version('v1', '1.2.3')] }));
    fireEvent.click(screen.getByTestId('software-versions-failed-retry'));
    expect(await screen.findByText('v1.2.3')).toBeInTheDocument();
    expect(readsOf(VERSIONS)).toBe(2);
    expect(screen.queryByTestId('software-versions-failed')).toBeNull();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    serve(VERSIONS, refused);
    render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    expect(await screen.findByTestId('software-versions-failed')).toHaveTextContent(/access|permission/i);
    expect(screen.queryByText('No versions found.')).toBeNull();
    expect(screen.queryByTestId('software-versions-failed-retry')).toBeNull();
  });

  it('a package without versions still says so', async () => {
    serve(VERSIONS, () => Promise.resolve(res({ data: [] })));
    render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    expect(await screen.findByText('No versions found.')).toBeInTheDocument();
  });

  it('versions that could not be read again stay under a notice, whose Retry reads them', async () => {
    let answer: Answer = () => Promise.resolve(res({ data: [version('v1', '1.2.3'), { ...version('v0', '1.0.0'), isLatest: false }] }));
    serve(VERSIONS, () => answer());
    render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    await screen.findByText('v1.0.0');
    answer = FAULTS[1]![1];
    fireEvent.click(screen.getByRole('button', { name: 'Set as latest' }));
    fireEvent.click(await screen.findByTestId('version-latest-confirm-submit'));
    const notice = await screen.findByTestId('software-versions-stale');
    expect(screen.getByText('v1.0.0')).toBeInTheDocument();
    answer = () => Promise.resolve(res({ data: [version('v2', '2.0.0')] }));
    fireEvent.click(notice.querySelector('button')!);
    expect(await screen.findByText('v2.0.0')).toBeInTheDocument();
    expect(screen.queryByTestId('software-versions-stale')).toBeNull();
  });

  it('never shows the versions of the package before, also not when they answer late', async () => {
    let late!: (r: Response) => void;
    fetchMock.mockImplementation((url: string) => {
      if (url === VERSIONS) return new Promise<Response>((resolve) => { late = resolve; });
      if (url === '/software/catalog/cat-2/versions') return Promise.resolve(res({ error: 'boom' }, 500));
      return Promise.resolve(res({ data: [] }));
    });
    const { rerender } = render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    await waitFor(() => expect(readsOf(VERSIONS)).toBe(1));
    rerender(<SoftwareVersionManager catalogId="cat-2" embedded />);
    expect(await screen.findByTestId('software-versions-failed')).toBeInTheDocument();
    await act(async () => { late(res({ data: [version('v1', '1.2.3')] })); });
    expect(screen.queryByText('v1.2.3')).toBeNull();
    expect(screen.getByTestId('software-versions-failed')).toBeInTheDocument();
  });

  it('clears the versions on screen when the next package cannot be read', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(
      url === VERSIONS ? res({ data: [version('v1', '1.2.3')] })
        : url === '/software/catalog/cat-2/versions' ? res({ error: 'boom' }, 500) : res({ data: [] })));
    const { rerender } = render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    await screen.findByText('v1.2.3');
    rerender(<SoftwareVersionManager catalogId="cat-2" embedded />);
    expect(await screen.findByTestId('software-versions-failed')).toBeInTheDocument();
    expect(screen.queryByText('v1.2.3')).toBeNull();
  });
});

describe('DeploymentSummaryCards', () => {
  const SUMMARY = /^\/software\/deployments\?/;
  const good = () => Promise.resolve(res({ data: [], pagination: { total: 2 } }));

  it.each(FAULTS)('%s is said with Retry, and no number is drawn', async (_name, failure) => {
    let answer = failure;
    serve(SUMMARY, () => answer());
    render(<DeploymentSummaryCards />);
    const notice = await screen.findByTestId('deployment-summary-failed-read');
    expect(screen.queryByTestId('deployment-summary-cards')).toBeNull();
    answer = good;
    fireEvent.click(notice.querySelector('button')!);
    expect(await screen.findByTestId('deployment-summary-in_progress')).toHaveTextContent('2');
    expect(screen.queryByTestId('deployment-summary-failed-read')).toBeNull();
    // Five numbers, asked for twice.
    expect(readsOf(SUMMARY)).toBe(10);
  });

  it('a refusal says that access is missing, without Retry', async () => {
    serve(SUMMARY, refused);
    render(<DeploymentSummaryCards />);
    expect((await screen.findByTestId('deployment-summary-denied')).querySelector('button')).toBeNull();
    expect(screen.queryByTestId('deployment-summary-cards')).toBeNull();
  });

  it('never shows the numbers of the organization before', async () => {
    let answer: Answer = good;
    serve(SUMMARY, () => answer());
    const { rerender } = render(<DeploymentSummaryCards />);
    await screen.findByTestId('deployment-summary-in_progress');
    answer = () => Promise.resolve(res({ error: 'boom' }, 500));
    h.scope = oneOrg('org-2');
    rerender(<DeploymentSummaryCards />);
    expect(screen.queryByTestId('deployment-summary-cards')).toBeNull();
    expect(await screen.findByTestId('deployment-summary-failed-read')).toBeInTheDocument();
  });

  it('is not read for all organizations', async () => {
    h.scope = allOrgs;
    render(<DeploymentSummaryCards />);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('DeploymentList for all organizations', () => {
  it('asks for an organization instead of reading, without the fleet view', async () => {
    h.scope = allOrgs;
    render(<DeploymentList />);
    expect(await screen.findByTestId('deployment-list-needs-org')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('deployment-list-error')).toBeNull();
    expect(screen.queryByTestId('deployment-list-empty')).toBeNull();
  });

  it('does not ask while the fleet view is not decided', async () => {
    h.scope = allOrgs;
    h.fleet = { eligible: false, active: false, pending: true };
    render(<DeploymentList />);
    await act(async () => {});
    expect(screen.queryByTestId('deployment-list-needs-org')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads when there is one organization only', async () => {
    h.scope = allOrgs;
    useOrgStore.setState({ organizations: [ORGS[0]] } as never);
    render(<DeploymentList />);
    await waitFor(() => expect(readsOf(/^\/software\/deployments\?/)).toBe(1));
    expect(screen.queryByTestId('deployment-list-needs-org')).toBeNull();
  });

  it('a refused list says that access is missing, without Retry', async () => {
    serve(/^\/software\/deployments\?/, refused);
    render(<DeploymentList />);
    expect(await screen.findByTestId('deployment-list-error')).toHaveTextContent(/access|permission/i);
    expect(screen.queryByTestId('deployment-list-error-retry')).toBeNull();
  });
});

describe('BuiltinPackagesPanel', () => {
  const PACKAGES = '/software/builtin-packages';
  const row = {
    key: 'controld_windows', name: 'Control D (Windows)', vendor: 'Control D', os: 'windows', version: '1.5.8', fileType: 'zip',
    requiredVars: [], uninstallCommand: 'x', catalogId: null, archived: false,
  };

  it.each(FAULTS)('%s is said with a Retry that reads again', async (_name, failure) => {
    let answer = failure;
    serve(PACKAGES, () => answer());
    render(<BuiltinPackagesPanel />);
    await screen.findByTestId('builtin-packages-error');
    let release!: (r: Response) => void;
    answer = () => new Promise<Response>((resolve) => { release = resolve; });
    fireEvent.click(screen.getByTestId('builtin-packages-error-retry'));
    // The panel stays while it reads, so Retry does not lose its place.
    expect(screen.getByTestId('builtin-packages-panel')).toBeInTheDocument();
    await act(async () => { release(res({ data: [row] })); });
    expect(await screen.findByText('Control D (Windows)')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-packages-error')).toBeNull();
    expect(readsOf(PACKAGES)).toBe(2);
  });

  it('a refusal says that access is missing, without Retry', async () => {
    serve(PACKAGES, refused);
    render(<BuiltinPackagesPanel />);
    expect(await screen.findByTestId('builtin-packages-error')).toHaveTextContent(/access|permission/i);
    expect(screen.queryByTestId('builtin-packages-error-retry')).toBeNull();
  });
});

describe('RemediateConfirmDialog', () => {
  const PREVIEW = /\/software-policies\/p1\/.*preview/;
  const policy = { id: 'p1', name: 'Standard apps', mode: 'allowlist' as const };
  const dialog = () => render(<RemediateConfirmDialog open policy={policy} onClose={vi.fn()} onQueued={vi.fn()} />);
  const preview = {
    policy, deviceIds: ['d1'], deviceCount: 1, uninstallCount: 1, software: [{ name: 'Zoom', deviceCount: 1 }], softwareDistinctCount: 1,
    sampleDevices: [{ deviceId: 'd1', hostname: 'host-d1', uninstalls: [{ name: 'Zoom', version: '5.1' }] }],
    totalTargetDevices: 1, capped: false, maxDevices: 500,
  };

  it.each(FAULTS)('%s of the preview is said with a Retry that reads it again', async (_name, failure) => {
    let answer = failure;
    fetchMock.mockImplementation(() => answer());
    dialog();
    await screen.findByTestId('software-remediate-preview-error');
    expect(screen.queryByTestId('software-remediate-empty')).toBeNull();
    expect(screen.getByTestId('confirm-software-remediate')).toHaveAttribute('aria-disabled', 'true');
    answer = () => Promise.resolve(res(preview));
    fireEvent.click(screen.getByTestId('software-remediate-preview-error-retry'));
    expect(await screen.findByText('host-d1')).toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([url]) => PREVIEW.test(String(url)))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('software-remediate-preview-error')).toBeNull();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    fetchMock.mockImplementation(refused);
    dialog();
    expect(await screen.findByTestId('software-remediate-preview-error')).toHaveTextContent(/access|permission/i);
    expect(screen.queryByTestId('software-remediate-preview-error-retry')).toBeNull();
  });
});

describe.each([
  ['the deployment list', () => <DeploymentList />, 1],
  ['the numbers above it', () => <DeploymentSummaryCards />, 5],
])('%s without a known organization', (_name, page, reads) => {
  const unknown = (status: string, error: string | null = null) => ({ ready: false, status, scope: null, orgId: null, org: null, error });

  it.each([['loading', null], ['error', 'Failed to fetch organizations'], ['empty', null]])('reads nothing while the scope is "%s"', async (status, error) => {
    h.scope = unknown(status, error);
    if (status !== 'loading') useOrgStore.setState({ organizations: [] } as never);
    render(page());
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('deployment-list-error')).toBeNull();
    expect(screen.queryByTestId('deployment-summary-failed-read')).toBeNull();
  });

  it('reads once the scope is known', async () => {
    h.scope = unknown('loading');
    const { rerender } = render(page());
    h.scope = oneOrg('org-1');
    rerender(page());
    await waitFor(() => expect(readsOf(/^\/software\/deployments[?/]/)).toBe(reads));
  });
});

describe('DeploymentList on "All organizations" before, and without, a list of them', () => {
  const show = (state: Record<string, unknown>) => {
    h.scope = allOrgs;
    useOrgStore.setState({ organizations: [], organizationsLoaded: false, ...state } as never);
    render(<DeploymentList />);
  };

  it('loads while the list is on its way', async () => {
    show({});
    expect(await screen.findByTestId('deployment-list-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-list-needs-org')).toBeNull();
  });

  it('says that the organizations could not be loaded, with Retry', () => {
    show({ organizationsFailure: 'failed' });
    expect(screen.queryByTestId('deployment-list-needs-org')).toBeNull();
    expect(within(screen.getByTestId('org-load-failed-state')).getByRole('button')).toBeInTheDocument();
  });

  it('says that access is missing after a refusal, without Retry', () => {
    show({ organizationsFailure: 'denied' });
    const said = screen.getByTestId('org-load-failed-state');
    expect(said).toHaveTextContent(/permission/);
    expect(within(said).queryByRole('button')).toBeNull();
  });
});

describe('DeploymentList refresh', () => {
  const row = { id: 'd-1', name: 'Kept', scheduleType: 'immediate', createdAt: '2026-01-01T00:00:00Z', status: 'completed', counts: { pending: 0, inProgress: 0, completed: 1, failed: 0, cancelled: 0, total: 1 } };
  const good: Answer = () => Promise.resolve(res({ data: [row], pagination: { total: 1 } }));

  it.each(FAULTS)('keeps its rows under a notice after %s', async (_name, fault) => {
    let answer = good;
    serve(/^\/software\/deployments\?/, () => answer());
    const { rerender } = render(<DeploymentList refreshToken={0} />);
    await screen.findByText('Kept');
    answer = fault;
    rerender(<DeploymentList refreshToken={1} />);
    const retry = await screen.findByTestId('deployment-list-stale-retry');
    expect(screen.getByText('Kept')).toBeInTheDocument();
    answer = good;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('deployment-list-stale')).toBeNull());
  });

  it('takes its rows away after a refusal', async () => {
    let answer = good;
    serve(/^\/software\/deployments\?/, () => answer());
    const { rerender } = render(<DeploymentList refreshToken={0} />);
    await screen.findByText('Kept');
    answer = refused;
    rerender(<DeploymentList refreshToken={1} />);
    expect(await screen.findByTestId('deployment-list-error')).toBeInTheDocument();
    expect(screen.queryByText('Kept')).toBeNull();
  });
});

describe('DeploymentList without a known organization', () => {
  const show = (status: string, error: string | null = null) => {
    h.scope = { ready: false, status, scope: null, orgId: null, org: null, error };
    render(<DeploymentList />);
  };

  it('loads while the scope is not known', async () => {
    show('loading');
    expect(await screen.findByTestId('deployment-list-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-list-needs-org')).toBeNull();
  });

  it('says that an organization is needed when there is none', () => {
    show('empty');
    expect(screen.getByTestId('deployment-list-needs-org')).toBeInTheDocument();
  });

  it('says that the organizations could not be loaded', () => {
    show('error', 'Failed to fetch organizations');
    expect(screen.getByTestId('org-load-failed-state')).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-list-loading')).toBeNull();
  });
});
