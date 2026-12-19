import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import SiteDevicesTab from './SiteDevicesTab';
import { parseListHash } from '../../shared/list/useListHashState';

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC', deviceCount: 12 };

describe('SiteDevicesTab — count + site-filtered "View all" (#9791)', () => {
  it('renders the device count the API returned', () => {
    render(<SiteDevicesTab site={site} />);
    expect(screen.getByTestId('site-detail-device-count')).toHaveTextContent('12');
  });

  it('defaults a missing count to 0', () => {
    render(<SiteDevicesTab site={{ ...site, deviceCount: undefined }} />);
    expect(screen.getByTestId('site-detail-device-count')).toHaveTextContent('0');
  });

  it('"View all" opens the devices list pinned to this org, agent class, and this site', () => {
    render(<SiteDevicesTab site={site} />);
    const href = screen.getByTestId('site-detail-devices-view-all-link').getAttribute('href') ?? '';
    const hash = href.slice(href.indexOf('#'));
    expect(hash).toContain(`orgId=${ORG_ID}`);
    const state = parseListHash(hash);
    expect(state.cls).toBe('agent');
    expect(state.filter?.conditions).toEqual([{ field: 'siteId', operator: 'equals', value: SITE_ID }]);
  });

  it('renders no "View all" link when the org id is not a uuid (never a broader fallback link)', () => {
    render(<SiteDevicesTab site={{ ...site, orgId: 'not-a-uuid' }} />);
    expect(screen.queryByTestId('site-detail-devices-view-all-link')).toBeNull();
  });

  it('link has a resting underline and a focus-visible ring', () => {
    render(<SiteDevicesTab site={site} />);
    const link = screen.getByTestId('site-detail-devices-view-all-link');
    expect(link.className).toContain('underline');
    expect(link.className).toContain('focus-visible:ring-2');
  });
});
