import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  save: vi.fn(),
  user: {
    id: 'u1',
    isPlatformAdmin: false,
    permissions: [{ resource: '*', action: '*' }],
    preferences: undefined as Record<string, unknown> | undefined,
  },
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: Object.assign(
    (selector: (state: { user: typeof h.user }) => unknown) => selector({ user: h.user }),
    { getState: () => ({ tokens: null, user: h.user }) },
  ),
}));
vi.mock('../../lib/userPreferences', () => ({ saveUserPreferences: h.save }));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => [] }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar, { footerNav, navSections, topLevelNav } from './Sidebar';
import { useRecentsStore } from '../../stores/recentsStore';
import { i18n } from '../../lib/i18n';

const sectionHrefs = (id: string) => navSections.find((s) => s.id === id)!.items.map((i) => i.href);
const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  h.user.preferences = undefined;
  h.save.mockReset().mockResolvedValue({});
  h.fetchWithAuth.mockReset().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);
  useRecentsStore.getState().hydrate(null);
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  await i18n.changeLanguage('en');
});
afterEach(() => { vi.clearAllMocks(); });

describe('the menu structure', () => {
  it('never repeats the name of an area group on a page inside it', () => {
    for (const s of navSections) {
      const names = Object.values(s.headings ?? {}).map((x) => x.label);
      for (const item of s.items) expect(names, `${s.id}/${item.name}`).not.toContain(item.name);
    }
  });

  it('leads with the six daily pages, in this order', () => {
    expect(topLevelNav.map((i) => i.href)).toEqual(['/', '/alerts', '/tickets', '/approvals', '/devices', '/organizations']);
  });

  it('has six areas, then Administration', () => {
    expect(navSections.map((s) => [s.id, s.label])).toEqual([
      ['fleet-management', 'Fleet'],
      ['security', 'Security'],
      ['backup', 'Backup'],
      ['billing', 'Service & Billing'],
      ['ai', 'AI'],
      ['reporting', 'Reports'],
      ['administration', 'Administration'],
    ]);
  });

  it('keeps each page with the object it works on', () => {
    for (const href of ['/scripts', '/jobs', '/remote', '/patches']) expect(sectionHrefs('fleet-management')).toContain(href);
    for (const href of ['/incidents', '/vulnerabilities']) expect(sectionHrefs('security')).toContain(href);
    expect(sectionHrefs('billing')).toEqual(['/timesheet', '/billing/quotes', '/contracts', '/agreements/templates', '/billing/invoices', '/billing/autopay', '/settings/catalog']);
  });

  it('links Tickets once and still gates it on the Service Management module', () => {
    const all = [...topLevelNav, ...navSections.flatMap((s) => s.items)];
    expect(all.filter((i) => i.href.startsWith('/tickets')).map((i) => i.href)).toEqual(['/tickets']);
    expect(topLevelNav.find((i) => i.href === '/tickets')!.requiresModule).toBe('service_management');
  });

  it('ends with one Settings link', () => {
    expect(footerNav.map((i) => i.href)).toEqual(['/settings']);
  });
});

describe('pinned pages', () => {
  const pinned = () => screen.getByTestId('sidebar-pinned');
  const hrefs = () => within(pinned()).getAllByRole('link').map((a) => a.getAttribute('href'));

  it('shows the defaults between the daily pages and the areas', () => {
    render(<Sidebar currentPath="/" />);
    expect(hrefs()).toEqual(['/scripts', '/remote', '/patches']);
    expect(follows(screen.getByRole('link', { name: 'Organizations' }), pinned())).toBe(true);
    expect(follows(pinned(), screen.getByTestId('nav-section-fleet-management'))).toBe(true);
  });

  it('shows the pages the user saved', () => {
    h.user.preferences = { navPins: ['/vulnerabilities', '/billing/quotes'] };
    render(<Sidebar currentPath="/" />);
    expect(hrefs()).toEqual(['/vulnerabilities', '/billing/quotes']);
  });

  it('drops a pinned page the user has no permission for', () => {
    h.user.permissions = [{ resource: 'scripts', action: 'read' }];
    try {
      render(<Sidebar currentPath="/" />);
      expect(hrefs()).toEqual(['/scripts']);
    } finally {
      h.user.permissions = [{ resource: '*', action: '*' }];
    }
  });

  it('saves to the account when a page is pinned or unpinned', async () => {
    render(<Sidebar currentPath="/vulnerabilities" />);
    fireEvent.click(screen.getByRole('button', { name: 'Pin Vulnerabilities' }));
    await waitFor(() => expect(h.save).toHaveBeenLastCalledWith({ navPins: ['/scripts', '/remote', '/patches', '/vulnerabilities'] }, expect.any(String)));
    fireEvent.click(within(pinned()).getByRole('button', { name: 'Unpin Scripts' }));
    await waitFor(() => expect(h.save).toHaveBeenLastCalledWith({ navPins: ['/remote', '/patches', '/vulnerabilities'] }, expect.any(String)));
  });

  it('goes back to the saved list when the save fails', async () => {
    h.save.mockRejectedValue(new Error('offline'));
    render(<Sidebar currentPath="/" />);
    fireEvent.click(within(pinned()).getByRole('button', { name: 'Unpin Scripts' }));
    await waitFor(() => expect(hrefs()).toEqual(['/scripts', '/remote', '/patches']));
  });

  it('fills only the pinned link of the open page and leaves its area closed', () => {
    const { container } = render(<Sidebar currentPath="/scripts" />);
    const filled = Array.from(container.querySelectorAll('a.bg-primary'));
    expect(filled.map((a) => a.getAttribute('href'))).toEqual(['/scripts']);
    expect(pinned().contains(filled[0]!)).toBe(true);
    expect(screen.getByTestId('nav-section-toggle-fleet-management')).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('Tickets', () => {
  it.each(['/tickets', '/tickets#type=problem', '/tickets/abc-123#type=problem'])('lights the one Tickets entry on %s', (url) => {
    window.history.replaceState(null, '', url);
    try {
      const { container } = render(<Sidebar currentPath={url.split('#')[0]} />);
      const lit = Array.from(container.querySelectorAll('a[aria-current="page"]')).map((a) => a.getAttribute('href'));
      expect(lit).toEqual(['/tickets']);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});

describe('where am I', () => {
  it('marks a closed area that holds the open page', () => {
    render(<Sidebar currentPath="/dns-security" />);
    const toggle = screen.getByTestId('nav-section-toggle-security');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('nav-section-here-security')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('nav-section-here-security')).toBeInTheDocument();
    expect(toggle).toHaveAccessibleName(/contains the current page/i);
    expect(screen.queryByTestId('nav-section-here-backup')).toBeNull();
  });
});

describe('the icon rail', () => {
  beforeEach(() => {
    localStorage.setItem('sidebar-mode', 'collapsed');
    h.fetchWithAuth.mockImplementation(async (url: string) =>
      (url === '/approvals/pending/count'
        ? { ok: true, status: 200, json: async () => ({ count: 3 }) }
        : { ok: false, status: 404, json: async () => ({}) }) as Response);
  });

  it('still shows that approvals are waiting', async () => {
    render(<Sidebar currentPath="/" />);
    const dot = await screen.findByTestId('nav-rail-badge-approvals');
    expect(dot.closest('a')).toHaveAttribute('href', '/approvals');
    expect(dot.closest('a')).toHaveAccessibleName(/3 pending approvals/);
  });

  it('keeps the pinned pages and Settings', () => {
    const { container } = render(<Sidebar currentPath="/" />);
    for (const href of ['/scripts', '/remote', '/patches', '/settings']) {
      expect(container.querySelectorAll(`a[href="${href}"]`), href).toHaveLength(1);
    }
  });
});

describe('Recent', () => {
  it('sits between the pinned pages and the areas, and holds five', () => {
    const s = useRecentsStore.getState();
    s.hydrate('u1');
    for (let i = 0; i < 8; i++) s.recordDevice({ id: `d${i}`, name: `dev${i}` });
    render(<Sidebar currentPath="/" />);
    const group = screen.getByTestId('sidebar-recent-group');
    expect(within(group).getAllByRole('link')).toHaveLength(5);
    expect(follows(screen.getByTestId('sidebar-pinned'), group)).toBe(true);
    expect(follows(group, screen.getByTestId('nav-section-fleet-management'))).toBe(true);
  });
});
