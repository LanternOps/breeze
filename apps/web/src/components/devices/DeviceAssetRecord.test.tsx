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

import DeviceAssetRecord from './DeviceAssetRecord';
import type { Device } from './deviceTypes';

const device = { id: 'd1', orgId: 'o1', siteId: 's1' } as Device;

describe('the link that assigns a contact', () => {
  it.each([[true, '/organizations/o1#contacts'], [false, 'no link']])('is there for a person who may open organizations: %s', (org, shown) => {
    opens.org = org;
    render(<DeviceAssetRecord device={device} />);
    expect(screen.getByTestId('contacts')).toHaveTextContent(shown);
  });
});
