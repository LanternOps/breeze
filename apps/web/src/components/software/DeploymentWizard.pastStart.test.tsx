import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { ORG, next, openConfigure, reply, sentDeployment, serveWizard } from './DeploymentWizard.trueSteps.testkit';

vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock('../../hooks/useOrgScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useOrgScope')>()),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: ORG, org: { id: ORG, name: 'Acme' }, error: null }),
}));
vi.mock('../shared/ScopeBadge', () => ({ ScopeBadge: () => null }));
// The device list has its own suite: DeploymentWizard.deviceList.test.tsx.
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: { getState: () => ({ tokens: null }) } }));
vi.mock('../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const PAST = 'This time is in the past. Choose a later one.';
const start = () => document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
const choose = (value: string) => fireEvent.change(start(), { target: { value } });
const schedule = () => fireEvent.click(screen.getByRole('radio', { name: /Schedule for later/ }));
const review = () => screen.queryByRole('button', { name: 'Create Deployment' });

beforeEach(() => { fetchMock.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('DeploymentWizard with a start time in the past', () => {
  it('refuses it at the field, and takes a later one', async () => {
    serveWizard(fetchMock);
    await openConfigure();
    schedule();
    expect(screen.queryByText(PAST)).toBeNull();
    choose('2020-01-01T10:00');
    expect(start()).toHaveAccessibleDescription(PAST);
    expect(start()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    choose('2099-01-01T10:00');
    expect(screen.queryByText(PAST)).toBeNull();
    next();
    expect(review()).toBeInTheDocument();
  });

  it('goes back to the field when the time passed under the review, and sends nothing', async () => {
    serveWizard(fetchMock);
    await openConfigure();
    schedule();
    choose('2099-01-01T10:00');
    next();
    vi.spyOn(Date, 'now').mockReturnValue(new Date('2099-01-01T10:01').getTime());
    fireEvent.click(review()!);
    expect(await screen.findByText(PAST)).toBeInTheDocument();
    expect(sentDeployment(fetchMock)).toBeNull();
  });

  it("drops the server's refusal once the time is changed", async () => {
    serveWizard(fetchMock, (url, init) =>
      url === '/software/deployments' && init?.method === 'POST' ? reply({ error: 'scheduledAt must be in the future' }, 400) : undefined);
    await openConfigure();
    schedule();
    choose('2099-01-01T10:00');
    next();
    fireEvent.click(review()!);
    await screen.findByText('scheduledAt must be in the future');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(start()).toBeInTheDocument());
    choose('2099-02-01T10:00');
    expect(screen.queryByText('scheduledAt must be in the future')).toBeNull();
  });
});
