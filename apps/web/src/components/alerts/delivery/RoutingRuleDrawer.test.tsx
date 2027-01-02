import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
import { fetchWithAuth } from '../../../stores/auth';
import RoutingRuleDrawer from './RoutingRuleDrawer';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function renderDrawer(props: { needsSite?: boolean } = {}) {
  const onSave = vi.fn();
  render(<RoutingRuleDrawer open mode="rule" rule={null} ownerScope="organization" showOwnerScope={false}
    orgId="org-1" channels={[{ id: 'ch-1', name: 'NOC', type: 'email', enabled: true }]} policies={[]} saving={false}
    onSave={onSave} onCancel={() => {}} onDirtyChange={() => {}} {...props} />);
  return { onSave };
}

beforeEach(() => { vi.clearAllMocks(); fetchMock.mockResolvedValue(json({ data: [] })); });

describe('routing sites loading', () => {
  it.each(['http', 'network'])('shows a retryable %s failure without blocking a rule with no site filter', async (failure) => {
    if (failure === 'http') fetchMock.mockResolvedValueOnce(json({ error: 'failed' }, false));
    else fetchMock.mockRejectedValueOnce(new Error('offline'));
    const { onSave } = renderDrawer();
    expect(await screen.findByTestId('routing-sites-error')).toHaveTextContent('Could not load sites. Try again.');
    fireEvent.change(screen.getByTestId('routing-rule-name'), { target: { value: 'NOC alerts' } });
    fireEvent.click(screen.getByTestId('routing-rule-channel-ch-1'));
    expect(screen.getByTestId('routing-rule-drawer-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('routing-rule-drawer-save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ siteIds: [] }));
    fetchMock.mockResolvedValueOnce(json({ data: [{ id: 'site-1', name: 'HQ' }] }));
    fireEvent.click(screen.getByTestId('routing-sites-retry'));
    expect(await screen.findByTestId('routing-rule-site-site-1')).toHaveTextContent('HQ');
    expect(screen.queryByTestId('routing-sites-error')).toBeNull();
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: 'Forbidden' }) } as Response);
    renderDrawer();
    expect(await screen.findByText("You don't have permission to view this.")).toBeInTheDocument();
    expect(screen.queryByTestId('routing-sites-retry')).toBeNull();
  });

  it('does not show an error or Retry for an organization with no sites', async () => {
    renderDrawer();
    // `fetchAllSites` (#6412) pages to exhaustion, so the request also
    // carries explicit `page`/`limit` params and an (undefined) init arg.
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/orgs/sites?organizationId=org-1&page=1&limit=100', undefined),
    );
    expect(screen.queryByTestId('routing-sites-error')).toBeNull();
    expect(screen.queryByTestId('routing-sites-retry')).toBeNull();
  });
});

describe('routing drawer layout', () => {
  it('keeps the footer outside the scrollable form body', async () => {
    renderDrawer();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = screen.getByTestId('routing-rule-drawer-body');
    const footer = screen.getByTestId('routing-rule-drawer-footer');
    expect(body).toHaveClass('flex-1', 'overflow-y-auto');
    expect(body).toContainElement(screen.getByTestId('routing-rule-name'));
    expect(footer).toContainElement(screen.getByTestId('routing-rule-drawer-save'));
    expect(body).not.toContainElement(footer);
    expect(body.parentElement).toBe(footer.parentElement);
  });
});

it('says beside Save what the rule still needs', async () => {
  renderDrawer();
  const save = screen.getByTestId('routing-rule-drawer-save');
  expect(save).toBeDisabled();
  expect(save).toHaveAccessibleDescription('Enter a name. Choose at least one channel.');
  fireEvent.change(screen.getByTestId('routing-rule-name'), { target: { value: 'NOC alerts' } });
  expect(save).toHaveAccessibleDescription('Choose at least one channel.');
  fireEvent.click(screen.getByTestId('routing-rule-channel-ch-1'));
  expect(save).toBeEnabled();
  expect(screen.queryByTestId('routing-rule-missing')).toBeNull();
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
});

it('asks a person limited to some sites for one of them: a rule without a site holds for every site', async () => {
  fetchMock.mockResolvedValue(json({ data: [{ id: 'site-1', name: 'HQ' }] }));
  const { onSave } = renderDrawer({ needsSite: true });
  const save = screen.getByTestId('routing-rule-drawer-save');
  fireEvent.change(screen.getByTestId('routing-rule-name'), { target: { value: 'NOC alerts' } });
  fireEvent.click(screen.getByTestId('routing-rule-channel-ch-1'));
  expect(save).toBeDisabled();
  expect(save).toHaveAccessibleDescription('Choose at least one of your sites.');
  fireEvent.click(await screen.findByTestId('routing-rule-site-site-1'));
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ siteIds: ['site-1'] }));
});
