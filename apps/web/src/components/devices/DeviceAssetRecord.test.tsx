import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const opens = vi.hoisted(() => ({ org: true, site: true }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => opens }));
vi.mock('../shared/ContactResponsibilitiesCard', () => ({
  default: ({ assignHref }: { assignHref?: string }) => <div data-testid="contacts">{assignHref ?? 'no link'}</div>,
}));
vi.mock('./PhysicalPlacementCard', () => ({ default: () => null }));
vi.mock('./DeviceBillingCard', () => ({ default: () => null }));
vi.mock('./DeviceGroupsCard', () => ({ default: () => null }));

import { useAuthStore } from '@/stores/auth';
import DeviceAssetRecord from './DeviceAssetRecord';
import type { Device } from './deviceTypes';

const device = { id: 'd1', orgId: 'o1', siteId: 's1' } as Device;

describe('the link that assigns a contact', () => {
  it.each([
    [true, 'write', '/organizations/o1#contacts'],
    [true, 'read', 'no link'],
    [false, 'write', 'no link'],
  ])('may open organizations: %s, with organizations:%s: %s', (org, action, shown) => {
    opens.org = org;
    useAuthStore.setState({ user: { id: 'u1', email: 'user@example.com', name: 'User', mfaEnabled: false, permissions: [{ resource: 'organizations', action }] } });
    render(<DeviceAssetRecord device={device} />);
    expect(screen.getByTestId('contacts')).toHaveTextContent(shown);
  });
});
