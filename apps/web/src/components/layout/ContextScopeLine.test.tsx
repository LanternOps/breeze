import { render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ContextScopeLine from './ContextScopeLine';

let mockStoreState: {
  currentOrgId: string | null;
  allOrgs: boolean;
  organizations: Array<{ id: string; name: string }>;
};

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof mockStoreState) => unknown) => selector(mockStoreState),
}));

const originalLocation = window.location;

function stubPathname(pathname: string) {
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { ...originalLocation, pathname },
  });
}

afterEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: originalLocation,
  });
});

beforeEach(() => {
  mockStoreState = {
    currentOrgId: 'org-1',
    allOrgs: false,
    organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Beta' }],
  };
});

describe('ContextScopeLine', () => {
  it('states the catalog contract on catalog routes regardless of context', () => {
    stubPathname('/scripts');
    render(<ContextScopeLine />);
    const line = screen.getByTestId('context-scope-line');
    expect(line.getAttribute('data-kind')).toBe('catalog');
    expect(line.textContent).toContain('Catalog — same for every organization');
  });

  // One script can belong to one customer, and a new one is given to one in the form.
  it.each(['/scripts/s-1', '/scripts/s-1/', '/scripts/new'])('does not call the page of one script (%s) the same for every organization', (path) => {
    stubPathname(path);
    for (const allOrgs of [false, true]) {
      mockStoreState = { ...mockStoreState, allOrgs, currentOrgId: allOrgs ? null : 'org-1' };
      const { container, unmount } = render(<ContextScopeLine />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it('renders nothing on the devices list in org view (its heading names the organization)', () => {
    stubPathname('/devices');
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  // Below 640px the header's org switcher is icon-only (#11598), so on a phone
  // this line is the only place the page names the customer it is showing.
  it('names the organization on an org-or-all page in org view, for phones only', () => {
    stubPathname('/alerts');
    render(<ContextScopeLine />);
    const line = screen.getByTestId('context-scope-line');
    expect(line.getAttribute('data-kind')).toBe('org');
    expect(line.textContent).toBe('Acme');
    // CSS-only: gone from 640px up, where the switcher shows the name itself.
    expect(line.className.split(/\s+/)).toContain('sm:hidden');
    // The switcher keeps the name as its accessible text at every width, so
    // this visual copy must not be announced a second time.
    expect(line.getAttribute('aria-hidden')).toBe('true');
  });

  it('names the organization on an org-required page in org view', () => {
    stubPathname('/backup');
    render(<ContextScopeLine />);
    const line = screen.getByTestId('context-scope-line');
    expect(line.getAttribute('data-kind')).toBe('org');
    expect(line.textContent).toBe('Acme');
  });

  it('renders nothing in org view until the organization record is known', () => {
    stubPathname('/alerts');
    mockStoreState.organizations = [];
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  it('states fleet view on an org-or-all page when All organizations is chosen', () => {
    stubPathname('/alerts');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    const line = screen.getByTestId('context-scope-line');
    expect(line.getAttribute('data-kind')).toBe('fleet');
    expect(line.textContent).toContain('Showing all organizations');
  });

  // #9035: the Devices list folds the scope into its own heading
  // ("Devices & Assets · All organizations"), so a separate line would repeat it.
  it('renders nothing on the devices list in fleet view (its heading carries the scope)', () => {
    stubPathname('/devices');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  it('still states fleet view on a device record page', () => {
    stubPathname('/devices/dev-1');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    expect(screen.getByTestId('context-scope-line').getAttribute('data-kind')).toBe('fleet');
  });

  it.each(['/discovery', '/monitoring', '/monitoring/printers'])('states fleet view on %s, which lists every organization', (path) => {
    stubPathname(path);
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    expect(screen.getByTestId('context-scope-line').getAttribute('data-kind')).toBe('fleet');
  });

  it('renders nothing for a transient null (not yet resolved context)', () => {
    stubPathname('/devices');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = false;
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  it('prompts on an org-required page in fleet view', () => {
    stubPathname('/backup');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    expect(screen.getByTestId('context-scope-line').getAttribute('data-kind')).toBe('org-required');
  });

  it('renders nothing on partner-settings pages', () => {
    stubPathname('/settings/users');
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  it('renders nothing on a quote DETAIL page even in fleet view (single-document suppression)', () => {
    // The document names its customer in its own header, and the line is the
    // only scroll-away content above the workspace's pinned chrome.
    stubPathname('/billing/quotes/q-1');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  it('still states fleet view on the quotes LIST page', () => {
    stubPathname('/billing/quotes');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    render(<ContextScopeLine />);
    expect(screen.getByTestId('context-scope-line').getAttribute('data-kind')).toBe('fleet');
  });

  it('renders nothing on the organization record, in fleet view or in org view (#5075)', () => {
    // The record's own header states its org (and flags a mismatched switcher
    // with a chip). "Showing all organizations" on a page about one named
    // customer is worse than silent — it contradicts the page.
    stubPathname('/organizations/org-2');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    const fleet = render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
    fleet.unmount();

    mockStoreState.currentOrgId = 'org-1';
    mockStoreState.allOrgs = false;
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });

  // The settings of one organization name it in their heading and take it from the address.
  it.each([
    ['All organizations', null, true],
    ['another organization', 'org-1', false],
  ])('renders nothing on the settings of one organization while the switcher shows %s', (_what, currentOrgId, allOrgs) => {
    stubPathname('/settings/organizations/org-2');
    mockStoreState.currentOrgId = currentOrgId;
    mockStoreState.allOrgs = allOrgs;
    render(<ContextScopeLine />);
    expect(screen.queryByTestId('context-scope-line')).toBeNull();
  });
});

it.each([['/scripts', 'catalog'], ['/reports', 'fleet'], ['/backup', 'org-required']])('the sign on %s keeps its size when the text takes two lines', (path, kind) => {
  mockStoreState = { ...mockStoreState, currentOrgId: null, allOrgs: true };
  stubPathname(path);
  render(<ContextScopeLine />);
  const line = screen.getByTestId('context-scope-line');
  expect(line).toHaveAttribute('data-kind', kind);
  expect(line.querySelector('svg')).toHaveClass('shrink-0');
});
