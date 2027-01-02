import '@/lib/i18n';
import type { ComponentProps } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
import { fetchWithAuth } from '../../../stores/auth';
import RoutingRuleDrawer from './RoutingRuleDrawer';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function renderDrawer(props: Partial<ComponentProps<typeof RoutingRuleDrawer>> = {}) {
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

describe('a channel of the rule that the list does not hold', () => {
  const stored = { id: 'r-1', orgId: 'org-1', partnerId: null, name: 'NOC alerts', priority: 10, conditions: {}, channelIds: ['ch-1', 'gone', 'far', 'dark'], escalationPolicyId: null, enabled: true, isDefault: false };
  const unlisted = (id: string) => (id === 'gone' ? 'deleted' as const : id === 'far' ? { name: 'Branch pager' } : 'unknown' as const);

  it('is shown ticked with what is known of it, and is saved as long as it is ticked', async () => {
    const { onSave } = renderDrawer({ rule: stored, unlisted });
    const boxes = screen.getAllByTestId('routing-rule-unlisted-channel');
    expect(boxes).toHaveLength(3);
    for (const box of boxes) expect(box).toBeChecked();
    expect(boxes[0]).toHaveAccessibleName('Deleted channel');
    expect(boxes[1]).toHaveAccessibleName('Branch pager');
    expect(boxes[2]).toHaveAccessibleName('Unknown');
    fireEvent.click(screen.getByTestId('routing-rule-drawer-save'));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ channelIds: ['ch-1', 'gone', 'far', 'dark'] }));

    // The box goes with the channel: the focus stays in the form.
    boxes[0]!.focus();
    fireEvent.click(boxes[0]!);
    expect(screen.queryByRole('checkbox', { name: 'Deleted channel' })).toBeNull();
    // Not on another channel: a second press of the space bar would change that one.
    expect(screen.getByTestId('routing-rule-escalation')).toHaveFocus();
    fireEvent.click(screen.getByTestId('routing-rule-drawer-save'));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ channelIds: ['ch-1', 'far', 'dark'] }));
    // The second click of a double click meets the channel that moved up.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Branch pager' }), { detail: 2 });
    fireEvent.click(screen.getByText('Branch pager'), { detail: 2 });
    expect(screen.getByRole('checkbox', { name: 'Branch pager' })).toBeChecked();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('as the only channel there is: the focus goes on to the next field, and Save says what is missing', async () => {
    renderDrawer({ rule: { ...stored, channelIds: ['gone'] }, channels: [], unlisted });
    const box = screen.getByTestId('routing-rule-unlisted-channel');
    expect(screen.queryByText('No channels configured yet.')).toBeNull();
    box.focus();
    fireEvent.click(box);
    expect(screen.queryByTestId('routing-rule-unlisted-channel')).toBeNull();
    expect(screen.getByTestId('routing-rule-escalation')).toHaveFocus();
    expect(screen.getByText('No channels configured yet.')).toBeInTheDocument();
    expect(screen.getByTestId('routing-rule-drawer-save')).toHaveAccessibleDescription('Choose at least one channel.');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('shows none for a rule whose channels are all in the list', async () => {
    renderDrawer({ rule: { ...stored, channelIds: ['ch-1'] } });
    expect(screen.queryByTestId('routing-rule-unlisted-channel')).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
});
