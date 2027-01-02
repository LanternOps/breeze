import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// With "All organizations" in the header the page lists only what belongs to the partner.
const scope = vi.hoisted(() => ({ currentOrgId: null as string | null, isPartnerScope: true, defaultOwnerScope: 'partner' }));
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({}), fetchWithAuth: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: scope.currentOrgId }) }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => scope }));
vi.mock('./AlertsTabStrip', () => ({ default: () => null }));
vi.mock('./delivery/RoutingSection', () => ({ default: () => null }));
vi.mock('./delivery/EscalationPoliciesSection', () => ({ default: () => null }));
vi.mock('./delivery/DeliveryRuleSetPreview', () => ({ default: () => null }));
import { fetchWithAuth } from '../../stores/auth';
import DeliveryPage from './DeliveryPage';
import NotificationChannelList from './NotificationChannelList';

const LINE = 'These are the settings for all organizations. Choose an organization to see its own channels, routing and escalation.';
const EMPTY = 'No channels for all organizations yet.';

beforeEach(() => {
  Object.assign(scope, { currentOrgId: null, isPartnerScope: true, defaultOwnerScope: 'partner' });
  vi.mocked(fetchWithAuth).mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }) as Response);
});

describe('Delivery with "All organizations"', () => {
  it('says above the lists whose settings they are, and that none of them has a channel', async () => {
    render(<DeliveryPage />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    const line = screen.getByText(LINE);
    expect(line.compareDocumentPosition(screen.getByTestId('delivery-channels')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says neither for one organization', async () => {
    Object.assign(scope, { currentOrgId: 'org-1', defaultOwnerScope: 'organization' });
    render(<DeliveryPage />);
    expect(await screen.findByText(/^No (notification )?channels (configured )?yet/)).toBeInTheDocument();
    expect(screen.queryByText(LINE)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('says neither while it is not known which organization is chosen', async () => {
    Object.assign(scope, { defaultOwnerScope: 'organization' });
    render(<DeliveryPage />);
    await screen.findByTestId('delivery-channels');
    expect(screen.queryByText(LINE)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('keeps the button that makes the first channel', () => {
    render(<NotificationChannelList channels={[]} onCreate={vi.fn()} />);
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New Channel' })).toBeInTheDocument();
  });
});
