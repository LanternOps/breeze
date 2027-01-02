import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { RecordHeader } from '@/components/shared/record';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '@/stores/orgStore';
import type { SiteRecordSite } from './SiteDevicesTab';
import { siteBreadcrumbs, siteHeader, type SiteHeaderOptions } from './SiteRecordHeader';

const granted = vi.hoisted(() => new Set<string>());
const flags = vi.hoisted(() => ({ ENABLE_ENDPOINT_MESSAGING: true }));
const claims = vi.hoisted(() => ({ scope: 'partner' as 'partner' | 'organization' | null }));
vi.mock('@/lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('@/lib/featureFlags')>()),
  get ENABLE_ENDPOINT_MESSAGING() { return flags.ENABLE_ENDPOINT_MESSAGING; },
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: claims.scope, orgId: null, partnerId: null } }),
}));

/** The site's header as the record page draws it. */
function SiteRecordHeader({ site, ...options }: { site: SiteRecordSite } & SiteHeaderOptions) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  return (
    <RecordHeader
      kind="site"
      id={site.id}
      record={site}
      spec={siteHeader(t, site, options)}
      breadcrumbs={siteBreadcrumbs(t, site)}
      can={can}
      testId="site-record"
    />
  );
}

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const OTHER_ORG_ID = '99999999-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC', status: 'active' };

const setStore = (patch: Record<string, unknown>) =>
  useOrgStore.setState({
    organizations: [
      { id: ORG_ID, name: 'Acme Corp' },
      { id: OTHER_ORG_ID, name: 'Other Co' },
    ] as never,
    organizationsLoaded: true,
    currentOrgId: ORG_ID,
    allOrgs: false,
    error: null,
    ...patch,
  });

describe('SiteRecordHeader', () => {
  beforeEach(() => {
    granted.clear();
    claims.scope = 'partner';
    flags.ENABLE_ENDPOINT_MESSAGING = true;
    setStore({});
  });

  it('renders ScopeBadge with the organization name from the org store', () => {
    render(<SiteRecordHeader site={site} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Main Office');
    expect(screen.getByTestId('site-record-scope-badge')).toHaveTextContent('Acme Corp');
  });

  it('a partner user gets a link to the organization record', () => {
    granted.add('organizations:read');
    render(<SiteRecordHeader site={site} />);
    expect(screen.getByTestId('site-record-org-link')).toHaveAttribute('href', `/organizations/${ORG_ID}`);
  });

  it('an organization user gets plain text, not a link their scope cannot open', () => {
    claims.scope = 'organization';
    render(<SiteRecordHeader site={site} />);
    expect(screen.queryByTestId('site-record-org-link')).toBeNull();
    expect(screen.getByTestId('site-record-scope-badge')).toHaveTextContent('Acme Corp');
  });

  it('no status chip is drawn', () => {
    render(<SiteRecordHeader site={site} />);
    expect(screen.queryByText(/^active$/i)).toBeNull();
    expect(screen.queryByTestId('site-record-status')).toBeNull();
  });

  it('the mismatch line appears when the header shows another organization', () => {
    setStore({ currentOrgId: OTHER_ORG_ID });
    render(<SiteRecordHeader site={site} />);
    expect(screen.getByTestId('site-record-scope-line')).toHaveTextContent('The header shows Other Co; this page shows Acme Corp');
  });

  it('the mismatch line appears when the header shows All organizations', () => {
    setStore({ currentOrgId: null, allOrgs: true });
    render(<SiteRecordHeader site={site} />);
    expect(screen.getByTestId('site-record-scope-line')).toHaveTextContent('all organizations');
  });

  it('no mismatch line when the header matches, while loading, or on error', () => {
    const { unmount } = render(<SiteRecordHeader site={site} />);
    expect(screen.queryByTestId('site-record-scope-line')).toBeNull();
    unmount();
    setStore({ currentOrgId: null, organizationsLoaded: false });
    const loading = render(<SiteRecordHeader site={site} />);
    expect(screen.queryByTestId('site-record-scope-line')).toBeNull();
    loading.unmount();
    setStore({ currentOrgId: null, error: 'boom' });
    render(<SiteRecordHeader site={site} />);
    expect(screen.queryByTestId('site-record-scope-line')).toBeNull();
  });

  it('Send message shows only with ENABLE_ENDPOINT_MESSAGING and endpoint_messages:send', () => {
    const onSendMessage = vi.fn();
    const { unmount } = render(<SiteRecordHeader site={site} onSendMessage={onSendMessage} />);
    expect(screen.queryByTestId('site-send-message')).toBeNull();
    unmount();

    granted.add('endpoint_messages:send');
    const withGrant = render(<SiteRecordHeader site={site} onSendMessage={onSendMessage} />);
    fireEvent.click(screen.getByTestId('site-send-message'));
    expect(onSendMessage).toHaveBeenCalledTimes(1);
    withGrant.unmount();

    flags.ENABLE_ENDPOINT_MESSAGING = false;
    render(<SiteRecordHeader site={site} onSendMessage={onSendMessage} />);
    expect(screen.queryByTestId('site-send-message')).toBeNull();
  });

  it('Edit shows only with sites:write and opens Details', () => {
    const onEdit = vi.fn();
    const { unmount } = render(<SiteRecordHeader site={site} onEdit={onEdit} />);
    expect(screen.queryByTestId('site-record-edit')).toBeNull();
    unmount();
    granted.add('sites:write');
    render(<SiteRecordHeader site={site} onEdit={onEdit} />);
    fireEvent.click(screen.getByTestId('site-record-edit'));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('breadcrumbs read Settings → Sites → site, and the back link returns to Sites (#9794)', () => {
    render(<SiteRecordHeader site={site} />);
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    const links = Array.from(crumbs.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['Settings', '/settings'],
      ['Sites', '/sites'],
    ]);
    expect(crumbs).toHaveTextContent('Main Office');
    expect(screen.getByRole('link', { name: 'Back to sites' })).toHaveAttribute('href', '/sites');
  });
});
