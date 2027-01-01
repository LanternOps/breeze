// Finding a routing rule or an escalation policy on /alerts/delivery.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })), registerOrgIdProvider: vi.fn(), useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: true } }) }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
import EscalationPoliciesSection from './EscalationPoliciesSection';
import RoutingSection from './RoutingSection';
import type { EditableRoutingRule, EscalationPolicy, RoutingRule } from './deliveryActions';
import type { ChannelChoice } from './useDeliveryResource';

const channels = [
  { id: 'ch-mail', name: 'Office mail', type: 'email', enabled: true, config: {} },
  { id: 'ch-noc', name: 'Night desk', type: 'slack', enabled: true, config: {} },
] as unknown as ChannelChoice[];
const policies: EscalationPolicy[] = [
  { id: 'ep-1', name: 'On-call', stepCount: 1, inherited: true },
  { id: 'ep-2', name: 'Managers', stepCount: 2, inherited: true },
];
const rule = (o: Partial<EditableRoutingRule>): EditableRoutingRule =>
  ({ id: 'r', orgId: 'org-1', partnerId: null, name: 'r', priority: 10, conditions: {}, channelIds: ['ch-mail'], escalationPolicyId: null, enabled: true, isDefault: false, ...o });
const rules: RoutingRule[] = [
  rule({ id: 'a', name: 'Servers', priority: 1, conditions: { severities: ['critical'] } }),
  rule({ id: 'b', name: 'Printers', priority: 2, channelIds: ['ch-noc'], escalationPolicyId: 'ep-2' }),
  rule({ id: 'd', name: 'Everything else', isDefault: true, priority: 1000000 }),
];
const shared = { channels, currentOrgId: 'org-1', isPartnerScope: false, defaultOwnerScope: 'organization' as const, onChanged: async () => {}, onUnauthorized: () => {} };
const rows = (prefix: string) => screen.queryAllByTestId(new RegExp(`^${prefix}-row-(a|b|default|ep-1|ep-2)$`)).map((el) => el.getAttribute('data-testid')!.slice(prefix.length + 5));
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

beforeEach(() => window.history.replaceState(null, '', '/alerts/delivery'));

describe('routing rules', () => {
  const show = () => render(<RoutingSection {...shared} rules={rules} policies={policies} />);

  it.each([
    ['its name', 'print', ['b', 'default']],
    ['the severity it matches', 'critical', ['a', 'default']],
    ['the channel it sends to', 'night desk', ['b', 'default']],
    ['the policy it escalates by', 'managers', ['b', 'default']],
  ])('finds a rule by %s, and keeps the row for everything else', (_what, text, found) => {
    show();
    type('routing-search', text);
    expect(rows('routing')).toEqual(found);
    expect(screen.getByTestId('routing-search-count')).toHaveTextContent('1 of 2 shown');
  });

  it('says that no rule matches, and shows all again when the search is cleared', async () => {
    show();
    type('routing-search', 'nothing like it');
    expect(rows('routing')).toEqual(['default']);
    fireEvent.click(screen.getByTestId('routing-no-match-clear-filters'));
    await waitFor(() => expect(rows('routing')).toEqual(['a', 'b', 'default']));
  });

  it('keeps the search in the address, apart from the one of the channels', async () => {
    window.history.replaceState(null, '', '/alerts/delivery#q=mail&ruleq=print');
    show();
    expect(rows('routing')).toEqual(['b', 'default']);
    type('routing-search', 'serv');
    expect(window.location.hash).toBe('#q=mail&ruleq=serv');
  });

  it('offers no search while there is no rule to find', () => {
    render(<RoutingSection {...shared} rules={[]} policies={policies} />);
    expect(screen.queryByTestId('routing-search')).toBeNull();
  });
});

describe('escalation policies', () => {
  const show = () => render(<EscalationPoliciesSection {...shared} policies={policies} />);

  it('finds a policy by its name', () => {
    show();
    type('escalation-search', 'manag');
    expect(rows('escalation')).toEqual(['ep-2']);
    expect(window.location.hash).toBe('#policyq=manag');
    expect(screen.getByTestId('escalation-search-count')).toHaveTextContent('1 of 2 shown');
  });

  it('says that no policy matches, not that there are none yet', async () => {
    window.history.replaceState(null, '', '/alerts/delivery#policyq=zzz');
    show();
    expect(screen.queryByTestId('escalation-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('escalation-no-match-clear-filters'));
    await waitFor(() => expect(rows('escalation')).toEqual(['ep-1', 'ep-2']));
  });
});
