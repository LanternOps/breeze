import '../../../lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '../../../stores/auth';
import type { NotificationChannel } from '../NotificationChannelList';
import type { EscalationPolicy, RoutingRule } from './deliveryActions';
import ChannelsSection from './ChannelsSection';

const channel = (id: string, more: Partial<NotificationChannel> = {}): NotificationChannel => ({
  id, name: id, orgId: 'org-1', type: 'email', enabled: true, config: { recipients: ['noc@example.com'] },
  createdAt: '2026-08-11T00:00:00Z', updatedAt: '2026-08-11T00:00:00Z', ...more,
});
const rule = (channelIds: string[], more: object = {}) =>
  ({ id: 'r1', orgId: 'org-1', partnerId: null, name: 'Critical', priority: 1, conditions: {}, channelIds, escalationPolicyId: null, enabled: true, isDefault: false, ...more }) as RoutingRule;
const policy = (channelIds: string[]) =>
  ({ id: 'p1', orgId: 'org-1', partnerId: null, name: 'On call', steps: [{ delayMinutes: 5, channelIds }] }) as EscalationPolicy;

const section = (channels: NotificationChannel[], routing?: { rules: RoutingRule[]; policies: EscalationPolicy[] }, siteLimited = false) => render(
  <>
    <ChannelsSection channels={channels} routing={routing} siteLimited={siteLimited} currentOrgId="org-1" isPartnerScope={false}
      defaultOwnerScope="organization" onChanged={async () => {}} onUnauthorized={() => {}} />
    <section id="delivery-routing"><h2>Routing</h2></section>
  </>,
);
const notes = () => screen.queryAllByTestId('channel-gets-no-alerts');

beforeEach(() => { useAuthStore.setState({ user: { canManagePartnerWide: true } as never }); });

describe('a channel that no routing row selects', () => {
  it('says that it gets no alerts yet, and leads to the routing', () => {
    section([channel('used'), channel('unused')], { rules: [rule(['used'])], policies: [] });
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toHaveTextContent('Gets no alerts yet, except from a monitor that names it itself: no active routing row selects it.');
    expect(notes()[0]).toHaveTextContent('Notifications inside Breeze arrive all the same.');
    expect(notes()[0]!.closest('[data-channel]')).toHaveAttribute('data-channel', 'unused');
    fireEvent.click(within(notes()[0]!).getByRole('button', { name: 'Go to routing' }));
    expect(screen.getByRole('heading', { name: 'Routing' })).toHaveFocus();
  });

  it('counts a row that is switched off as none, and the "Everything else" row as one', () => {
    const { unmount } = section([channel('a')], { rules: [rule(['a'], { enabled: false })], policies: [] });
    expect(notes()).toHaveLength(1);
    unmount();
    section([channel('a')], { rules: [rule(['a'], { isDefault: true, inherited: true })], policies: [] });
    expect(notes()).toHaveLength(0);
  });

  it.each([
    ['the routing is not known', undefined, false, {}],
    ['an escalation policy sends through it', { rules: [], policies: [policy(['a'])] }, false, {}],
    ['the person is limited to some sites', { rules: [], policies: [] }, true, {}],
    ['it is switched off', { rules: [], policies: [] }, false, { enabled: false }],
  ])('says nothing when %s', (_label, routing, siteLimited, more) => {
    section([channel('a', more)], routing, siteLimited);
    expect(notes()).toHaveLength(0);
  });

  it('says nothing of a partner-wide channel to a person who may not see the rows of every organization', () => {
    const { unmount } = section([channel('a', { orgId: null })], { rules: [], policies: [] });
    expect(notes()).toHaveLength(1);
    unmount();
    useAuthStore.setState({ user: { canManagePartnerWide: false } as never });
    section([channel('a', { orgId: null })], { rules: [], policies: [] });
    expect(notes()).toHaveLength(0);
  });
});

describe('the texts about a new channel', () => {
  it('promise no alerts without a routing rule', () => {
    const { unmount } = section([]);
    expect(screen.getByText(/No notification channels yet/)).toHaveTextContent('then select it in a routing rule');
    unmount();
    section([channel('a', { orgId: null })]);
    expect(screen.getByTitle(/^Partner-wide channel/)).toHaveAttribute('title', expect.stringContaining('once it is selected in a routing rule'));
    expect(screen.queryByTitle(/receives alerts from every/)).toBeNull();
  });
});
