import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '../../../lib/i18n';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NotificationChannel } from '../NotificationChannelList';

vi.mock('./deliveryActions', () => ({
  runChannelSave: vi.fn(),
  runChannelDelete: vi.fn(),
  runChannelTest: vi.fn(),
  fetchChannelRoutingImpact: vi.fn(),
}));

import ChannelsSection from './ChannelsSection';
import { fetchChannelRoutingImpact } from './deliveryActions';

const channel: NotificationChannel = {
  id: 'ch-1',
  name: 'NOC webhook',
  type: 'webhook',
  enabled: true,
  config: { url: 'https://example.com/hook', method: 'POST' },
  createdAt: '2026-08-11T00:00:00Z',
  updatedAt: '2026-08-11T00:00:00Z',
};
const rule = (id: string, name: string, isDefault = false) => ({ id, name, isDefault });

const other: NotificationChannel = { ...channel, id: 'ch-2', name: 'Night pager' };
const owned = (id: string, name: string, orgId: string | null, orgName: string | null) => ({ id, name, orgId, orgName, isDefault: false });
/** The whole answer of the API; its type in `deliveryActions.ts` names the routing rules only. */
const answers = (value: object) => vi.mocked(fetchChannelRoutingImpact).mockResolvedValue(value as never);

function openDeleteConfirm(currentOrgId: string | null = 'org-1') {
  render(
    <ChannelsSection
      channels={[channel, other]}
      currentOrgId={currentOrgId}
      isPartnerScope={false}
      defaultOwnerScope="organization"
      onChanged={async () => {}}
      onUnauthorized={() => {}}
    />
  );
  fireEvent.click(screen.getAllByTitle('Delete channel')[0]!);
}

describe('ChannelsSection delete confirm (#12002)', () => {
  beforeEach(() => { vi.mocked(fetchChannelRoutingImpact).mockReset(); });

  it('names the rules the delete leaves with no channels apart from the rules that only lose this channel', async () => {
    vi.mocked(fetchChannelRoutingImpact).mockResolvedValue({
      emptied: [rule('r-1', 'Critical to NOC'), rule('d', 'Everything else', true)],
      reduced: [rule('r-2', 'Disk alerts')],
    });
    openDeleteConfirm();
    expect(fetchChannelRoutingImpact).toHaveBeenCalledWith('ch-1');
    expect(await screen.findByTestId('channel-delete-emptied-rules')).toHaveTextContent('Leaves 2 routing rules with no channels: Critical to NOC, Everything else');
    expect(screen.getByTestId('channel-delete-reduced-rules')).toHaveTextContent('Also removed from 1 routing rule: Disk alerts');
  });

  it('uses the singular form and omits an empty group', async () => {
    vi.mocked(fetchChannelRoutingImpact).mockResolvedValue({ emptied: [rule('r-1', 'Critical to NOC')], reduced: [] });
    openDeleteConfirm();
    expect(await screen.findByTestId('channel-delete-emptied-rules')).toHaveTextContent('Leaves 1 routing rule with no channels: Critical to NOC');
    expect(screen.queryByTestId('channel-delete-reduced-rules')).toBeNull();
  });

  it('keeps Delete disabled until the routing check answers', async () => {
    let answer!: (value: { emptied: never[]; reduced: never[] }) => void;
    vi.mocked(fetchChannelRoutingImpact).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    openDeleteConfirm();
    expect(screen.getByTestId('channel-delete-confirm')).toHaveAttribute('aria-disabled', 'true');
    answer({ emptied: [], reduced: [] });
    await waitFor(() => expect(screen.getByTestId('channel-delete-confirm')).toHaveAttribute('aria-disabled', 'false'));
    expect(screen.queryByTestId('channel-delete-emptied-rules')).toBeNull();
    expect(screen.queryByTestId('channel-delete-reduced-rules')).toBeNull();
    expect(screen.queryByTestId('channel-delete-impact-failed')).toBeNull();
  });

  it('says the routing rules could not be checked when the check fails, then allows Delete', async () => {
    vi.mocked(fetchChannelRoutingImpact).mockResolvedValue(null);
    openDeleteConfirm();
    expect(await screen.findByTestId('channel-delete-impact-failed')).toHaveTextContent('Could not check which routing rules and escalation policies use this channel');
    expect(screen.getByTestId('channel-delete-confirm')).toHaveAttribute('aria-disabled', 'false');
    expect(screen.queryByTestId('channel-delete-emptied-rules')).toBeNull();
  });

  it('names the escalation policies that notify through the channel, and counts those that the person may not see', async () => {
    answers({ emptied: [], reduced: [], escalation: { policies: [owned('e-1', 'On-call', 'org-1', 'Northwind'), owned('e-2', 'Night shift', 'org-1', 'Northwind')], hidden: 1 } });
    openDeleteConfirm();
    expect(await screen.findByTestId('channel-delete-policies')).toHaveTextContent('2 escalation policies no longer notify through it: On-call, Night shift');
    expect(screen.getByTestId('channel-delete-hidden-policies')).toHaveTextContent('Also used in 1 escalation policy that you cannot see');
  });

  it.each([[1, '1 routing rule that you cannot see loses this channel.'], [3, '3 routing rules that you cannot see lose this channel.']])(
    'says in a sentence of its own that %s rules out of sight lose it too', async (hiddenRules, text) => {
      answers({ emptied: [], reduced: [rule('r-2', 'Disk alerts')], hiddenRules });
      openDeleteConfirm();
      expect((await screen.findByTestId('channel-delete-hidden-rules')).textContent).toBe(text);
      expect(screen.getByTestId('channel-delete-reduced-rules')).toHaveTextContent('Also removed from 1 routing rule: Disk alerts');
    });

  it.each([[{ hiddenRules: 0 }], [{}]])('says nothing of them when there are none, or an older server does not count them: %j', async (part) => {
    answers({ emptied: [], reduced: [rule('r-2', 'Disk alerts')], ...part });
    openDeleteConfirm();
    await screen.findByTestId('channel-delete-reduced-rules');
    expect(screen.queryByTestId('channel-delete-hidden-rules')).toBeNull();
  });

  it('with several organizations in view, each rule and policy says whose it is', async () => {
    answers({
      emptied: [owned('r-1', 'Critical', 'org-1', 'Northwind')], reduced: [owned('r-2', 'Critical', 'org-2', 'Contoso')],
      escalation: { policies: [owned('e-1', 'On-call', 'org-2', 'Contoso'), owned('e-2', 'On-call', null, null)], hidden: 0 },
    });
    openDeleteConfirm(null);
    expect(await screen.findByTestId('channel-delete-emptied-rules')).toHaveTextContent('Critical (Northwind)');
    expect(screen.getByTestId('channel-delete-reduced-rules')).toHaveTextContent('Critical (Contoso)');
    expect(screen.getByTestId('channel-delete-policies')).toHaveTextContent('On-call (Contoso), On-call (All organizations)');
    expect(screen.queryByTestId('channel-delete-hidden-policies')).toBeNull();
  });

  it('a late answer for the channel asked about before does not replace the newer one', async () => {
    const late: Array<(value: never) => void> = [];
    vi.mocked(fetchChannelRoutingImpact).mockImplementation(() => new Promise((resolve) => { late.push(resolve as never); }));
    openDeleteConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getAllByTitle('Delete channel')[1]!);
    await act(async () => { late[1]!({ emptied: [], reduced: [owned('r-2', 'Of the second', 'org-1', null)] } as never); });
    await act(async () => { late[0]!({ emptied: [], reduced: [owned('r-1', 'Of the first', 'org-1', null)] } as never); });
    expect(screen.getByTestId('channel-delete-reduced-rules')).toHaveTextContent('Of the second');
    expect(screen.getByTestId('channel-delete-confirm')).toHaveAttribute('aria-disabled', 'false');
  });
});
