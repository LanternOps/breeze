import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@/lib/i18n';
import { activeContractsHash, overdueInvoicesHash } from '@/lib/orgLinks';
import OrgBillingTab from './OrgBillingTab';
import type { InvoicesPageProps } from '../../billing/InvoicesPage';
import type { QuotesPageProps } from '../../billing/quotes/QuotesPage';

// The three embedded pages are exercised by their own test suites (including
// their `lockedOrgId` behavior) — stub them here so this test proves only what
// OrgBillingTab itself is responsible for: mounting all three, locked to the
// record's org, gated on each one's own read grant.
vi.mock('../../contracts/ContractsList', () => ({
  default: ({ lockedOrgId, lockedOrgName }: { lockedOrgId?: string; lockedOrgName?: string }) => (
    <div data-testid="stub-contracts-list" data-name={lockedOrgName}>contracts:{lockedOrgId}</div>
  ),
}));
vi.mock('../../billing/InvoicesPage', () => ({
  default: ({ lockedOrgId, lockedOrgName }: InvoicesPageProps) => (
    <div data-testid="stub-invoices-page" data-name={lockedOrgName}>invoices:{lockedOrgId}</div>
  ),
}));
vi.mock('../../billing/quotes/QuotesPage', () => ({
  default: ({ lockedOrgId, lockedOrgName }: QuotesPageProps) => (
    <div data-testid="stub-quotes-page" data-name={lockedOrgName}>quotes:{lockedOrgId}</div>
  ),
}));
vi.mock('../../agreements/SignedAgreementsPage', () => ({
  default: ({ lockedOrgId, lockedOrgName, defaultUnlinkedOnly }: { lockedOrgId?: string; lockedOrgName?: string; defaultUnlinkedOnly?: boolean }) => (
    <div data-testid="stub-signed-agreements" data-name={lockedOrgName}>agreements:{lockedOrgId}:{String(defaultUnlinkedOnly)}</div>
  ),
}));

type Perm = { resource: string; action: string };
const grantedPermissions = vi.hoisted(() => ({ current: [{ resource: '*', action: '*' }] as Perm[] }));
vi.mock('@/lib/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/permissions')>();
  return {
    ...actual,
    usePermissions: () => ({
      permissions: grantedPermissions.current,
      can: (resource: string, action: string) =>
        actual.hasPermission(grantedPermissions.current as never, resource as never, action as never),
    }),
  };
});

const ORG_ID = 'org-record-1';

describe('OrgBillingTab', () => {
  it('renders Contracts, Invoices and Quotes, each locked to the record org, for a user with every grant', () => {
    grantedPermissions.current = [{ resource: '*', action: '*' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    expect(screen.getByTestId('stub-contracts-list')).toHaveTextContent(`contracts:${ORG_ID}`);
    expect(screen.getByTestId('stub-invoices-page')).toHaveTextContent(`invoices:${ORG_ID}`);
    expect(screen.getByTestId('stub-quotes-page')).toHaveTextContent(`quotes:${ORG_ID}`);
    // The `:undefined` half asserts the embed does NOT default to unlinked-only.
    expect(screen.getByTestId('stub-signed-agreements')).toHaveTextContent(`agreements:${ORG_ID}:undefined`);
  });

  it('gives every list the name of the organization, so that none reads them all', () => {
    grantedPermissions.current = [{ resource: '*', action: '*' }];
    render(<OrgBillingTab orgId={ORG_ID} orgName="Acme" />);
    for (const id of ['stub-contracts-list', 'stub-invoices-page', 'stub-quotes-page', 'stub-signed-agreements']) {
      expect(screen.getByTestId(id)).toHaveAttribute('data-name', 'Acme');
    }
  });

  it('renders Contracts first, then Invoices, then Quotes, then Agreements', () => {
    grantedPermissions.current = [{ resource: '*', action: '*' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    const sections = screen.getByTestId('org-billing-tab').querySelectorAll('details');
    expect(sections).toHaveLength(4);
    expect(sections[0]).toHaveAttribute('data-testid', 'org-billing-section-contracts');
    expect(sections[1]).toHaveAttribute('data-testid', 'org-billing-section-invoices');
    expect(sections[2]).toHaveAttribute('data-testid', 'org-billing-section-quotes');
    expect(sections[3]).toHaveAttribute('data-testid', 'org-billing-section-agreements');
  });

  it('opens all four sections by default', () => {
    grantedPermissions.current = [{ resource: '*', action: '*' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    for (const testId of ['org-billing-section-contracts', 'org-billing-section-invoices', 'org-billing-section-quotes', 'org-billing-section-agreements']) {
      expect((screen.getByTestId(testId) as HTMLDetailsElement).open).toBe(true);
    }
  });

  describe('opened by a link that names the rows of one list', () => {
    const openSections = () =>
      [...screen.getByTestId('org-billing-tab').querySelectorAll('details')]
        .filter((d) => d.open)
        .map((d) => d.getAttribute('data-testid')!.replace('org-billing-section-', ''));
    const go = (hash: string) => act(() => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    beforeEach(() => {
      grantedPermissions.current = [{ resource: '*', action: '*' }];
      window.location.hash = '';
    });
    afterEach(() => { window.location.hash = ''; });

    it('folds the lists above the one that the link names, and loads them all', () => {
      window.location.hash = overdueInvoicesHash();
      render(<OrgBillingTab orgId={ORG_ID} />);
      expect(openSections()).toEqual(['invoices', 'quotes', 'agreements']);
      expect(screen.getByTestId('stub-contracts-list')).toBeInTheDocument();
    });

    it('folds nothing for the first list, and follows a link pressed while the tab is open', () => {
      window.location.hash = activeContractsHash();
      render(<OrgBillingTab orgId={ORG_ID} />);
      expect(openSections()).toEqual(['contracts', 'invoices', 'quotes', 'agreements']);
      go(overdueInvoicesHash());
      expect(openSections()).toEqual(['invoices', 'quotes', 'agreements']);
      go('#billing');
      expect(openSections()).toEqual(['contracts', 'invoices', 'quotes', 'agreements']);
    });

    it('keeps the contracts open for who cannot read the list that the link names', () => {
      grantedPermissions.current = [{ resource: 'contracts', action: 'read' }, { resource: 'quotes', action: 'read' }];
      window.location.hash = overdueInvoicesHash();
      render(<OrgBillingTab orgId={ORG_ID} />);
      expect(openSections()).toEqual(['contracts', 'quotes']);
    });
  });

  // A user holding only ONE of the tab's ANY-of grants (orgRecordTabs.ts's
  // TAB_PERMISSION.billing) must see exactly that one section — never the
  // other two rendered as AccessDenied panels beside it (#5110 review).
  it('shows only the Invoices section for a user with invoices:read alone', () => {
    grantedPermissions.current = [{ resource: 'invoices', action: 'read' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    expect(screen.queryByTestId('stub-contracts-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('stub-invoices-page')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-quotes-page')).not.toBeInTheDocument();
  });

  it('shows only the Quotes section for a user with quotes:read alone', () => {
    grantedPermissions.current = [{ resource: 'quotes', action: 'read' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    expect(screen.queryByTestId('stub-contracts-list')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-invoices-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('stub-quotes-page')).toBeInTheDocument();
  });

  // The docblock's stated contract: collapsing a section only hides it, it
  // never unmounts the embedded page — so its fetch and list state survive a
  // collapse/re-expand instead of re-loading from scratch.
  it('keeps a collapsed section mounted rather than unmounting it', () => {
    grantedPermissions.current = [{ resource: '*', action: '*' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    const invoicesSection = screen.getByTestId('org-billing-section-invoices') as HTMLDetailsElement;
    expect(invoicesSection.open).toBe(true);
    fireEvent.click(invoicesSection.querySelector('summary')!);
    expect(invoicesSection.open).toBe(false);
    // Still in the DOM — collapsing toggles `open`, not React unmount.
    expect(screen.getByTestId('stub-invoices-page')).toBeInTheDocument();
  });
  it('shows only the Agreements section for a user with agreements:read alone', () => {
    grantedPermissions.current = [{ resource: 'agreements', action: 'read' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    expect(screen.queryByTestId('stub-contracts-list')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-invoices-page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stub-quotes-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('stub-signed-agreements')).toBeInTheDocument();
  });

  it('hides Agreements for a user holding contracts:read but not agreements:read', () => {
    grantedPermissions.current = [{ resource: 'contracts', action: 'read' }];
    render(<OrgBillingTab orgId={ORG_ID} />);
    expect(screen.getByTestId('stub-contracts-list')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-signed-agreements')).not.toBeInTheDocument();
  });
});
