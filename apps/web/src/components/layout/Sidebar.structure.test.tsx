import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  save: vi.fn(),
  toast: vi.fn(),
  brandMounts: 0,
  /** `users.preferences.navPins` on the server; undefined = never saved. */
  account: undefined as string[] | undefined,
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
vi.mock('../shared/Toast', async (original) => ({ ...(await original<object>()), showToast: h.toast }));
vi.mock('./BrandHeader', async () => {
  const { useEffect } = await import('react');
  return { default: () => { useEffect(() => { h.brandMounts += 1; }, []); return null; } };
});

import Sidebar, { footerNav, navSections, topLevelNav } from './Sidebar';
import { useOrgStore } from '../../stores/orgStore';
import { useRecentsStore } from '../../stores/recentsStore';
import { i18n } from '../../lib/i18n';

const sectionHrefs = (id: string) => navSections.find((s) => s.id === id)!.items.map((i) => i.href);
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
/** A user whose account already has this list, in this browser and on the server. */
const withPins = (navPins: string[]) => { h.account = navPins; h.user.preferences = { navPins }; };
const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  h.user.preferences = undefined;
  h.account = undefined;
  h.brandMounts = 0;
  h.toast.mockReset();
  h.save.mockReset().mockImplementation(async ({ navPins }: { navPins: string[] }) => { withPins(navPins); });
  h.fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    (url === '/users/me' ? answer({ id: h.user.id, preferences: { navPins: h.account } }) : answer({}, 404)));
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

  it('keeps a pin of Sites that was saved under its former address, and can unpin it', async () => {
    withPins(['/settings/sites', '/scripts']);
    render(<Sidebar currentPath="/" />);
    expect(hrefs()).toEqual(['/sites', '/scripts']);
    unpin('Sites');
    await waitFor(() => expect(h.account).toEqual(['/scripts']));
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

  const pin = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Pin ${name}`, hidden: true }));
  const unpin = (name: string) => fireEvent.click(within(pinned()).getByRole('button', { name: `Unpin ${name}` }));
  const saved = () => h.save.mock.calls.map(([patch]) => (patch as { navPins: string[] }).navPins);

  it('shows a change at once, and takes it back and says so when the save fails', async () => {
    h.save.mockRejectedValue(new Error('offline'));
    render(<Sidebar currentPath="/" />);
    unpin('Scripts');
    expect(hrefs()).toEqual(['/remote', '/patches']);
    await waitFor(() => expect(hrefs()).toEqual(['/scripts', '/remote', '/patches']));
    expect(h.toast).toHaveBeenCalledWith({ type: 'error', message: expect.any(String) });
  });

  it('adds to the list the account has now, not the one from sign-in', async () => {
    withPins(['/scripts']);
    h.account = ['/scripts', '/discovery']; // pinned in another browser
    render(<Sidebar currentPath="/" />);
    pin('Vulnerabilities');
    await waitFor(() => expect(hrefs()).toEqual(['/scripts', '/discovery', '/vulnerabilities']));
    expect(saved()).toEqual([['/scripts', '/discovery', '/vulnerabilities']]);
  });

  it('saves one change at a time, and a failed one takes only itself back', async () => {
    withPins(['/scripts']);
    let fail = (_: Error) => {};
    h.save.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    render(<Sidebar currentPath="/" />);
    pin('Vulnerabilities');
    await waitFor(() => expect(h.save).toHaveBeenCalledTimes(1));
    pin('Network Discovery');
    pin('Sites');
    expect(hrefs()).toEqual(['/scripts', '/vulnerabilities', '/discovery', '/sites']);
    await Promise.resolve();
    expect(h.save).toHaveBeenCalledTimes(1);
    fail(new Error('offline'));
    await waitFor(() => expect(hrefs()).toEqual(['/scripts', '/discovery', '/sites']));
    expect(h.account).toEqual(['/scripts', '/discovery', '/sites']);
  });

  it('keeps a saved page that is not in the menu right now', async () => {
    withPins(['/extensions/example/page', '/scripts']);
    render(<Sidebar currentPath="/" />);
    expect(hrefs()).toEqual(['/scripts']);
    pin('Vulnerabilities');
    await waitFor(() => expect(h.account).toEqual(['/extensions/example/page', '/scripts', '/vulnerabilities']));
  });

  it('does not save to another account that signed in meanwhile', async () => {
    h.fetchWithAuth.mockImplementation(async (url: string) => (url === '/users/me' ? answer({ id: 'u2', preferences: {} }) : answer({}, 404)));
    render(<Sidebar currentPath="/" />);
    unpin('Scripts');
    await waitFor(() => expect(hrefs()).toEqual(['/scripts', '/remote', '/patches']));
    expect(h.save).not.toHaveBeenCalled();
  });

  it('drops a change that waits when another user signs in here', async () => {
    h.save.mockImplementation(() => new Promise(() => {}));
    const view = render(<Sidebar currentPath="/" />);
    unpin('Scripts');
    await waitFor(() => expect(h.save).toHaveBeenCalled());
    expect(hrefs()).toEqual(['/remote', '/patches']);
    h.user.id = 'u2';
    try {
      view.rerender(<Sidebar currentPath="/" />);
      expect(hrefs()).toEqual(['/scripts', '/remote', '/patches']);
    } finally {
      h.user.id = 'u1';
    }
  });

  const EIGHT = ['/scripts', '/remote', '/patches', '/vulnerabilities', '/discovery', '/sites', '/software', '/pam'];

  it('stops at eight', async () => {
    withPins(EIGHT);
    render(<Sidebar currentPath="/" />);
    const more = screen.getAllByRole('button', { name: /You can pin up to 8 pages/, hidden: true });
    expect(more[0]).toBeDisabled();
    fireEvent.click(more[0]!);
    expect(hrefs()).toEqual(EIGHT);
    unpin('Scripts');
    await waitFor(() => expect(h.account).toHaveLength(7));
    expect(screen.queryAllByRole('button', { name: /You can pin up to 8 pages/, hidden: true })).toEqual([]);
  });

  it('counts only the pins the user can see', () => {
    withPins([...EIGHT.slice(0, 7), '/extensions/example/page']);
    render(<Sidebar currentPath="/" />);
    expect(hrefs()).toHaveLength(7);
    expect(screen.getByRole('button', { name: 'Pin Reports', hidden: true })).toBeEnabled();
  });

  it('leaves out the pages of a module that is off', () => {
    withPins(['/scripts', '/billing/quotes']);
    const mode = useOrgStore.getState().serviceManagementMode;
    useOrgStore.setState({ serviceManagementMode: 'off' as typeof mode });
    try {
      render(<Sidebar currentPath="/" />);
      expect(hrefs()).toEqual(['/scripts']);
    } finally {
      useOrgStore.setState({ serviceManagementMode: mode });
    }
  });

  it('moves the focus to the next pin, then the last one, then the group', () => {
    withPins(['/scripts', '/remote', '/patches']);
    render(<Sidebar currentPath="/" />);
    unpin('Remote Access');
    expect(within(pinned()).getByRole('button', { name: 'Unpin Patches' })).toHaveFocus();
    unpin('Patches');
    expect(within(pinned()).getByRole('button', { name: 'Unpin Scripts' })).toHaveFocus();
    unpin('Scripts');
    expect(pinned()).toHaveFocus();
  });

  it('fills only the pinned link of the open page and leaves its area closed', () => {
    const { container } = render(<Sidebar currentPath="/scripts" />);
    const filled = Array.from(container.querySelectorAll('a.bg-primary'));
    expect(filled.map((a) => a.getAttribute('href'))).toEqual(['/scripts']);
    expect(pinned().contains(filled[0]!)).toBe(true);
    expect(screen.getByTestId('nav-section-toggle-fleet-management')).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('"Collapse all sections"', () => {
  const collapseAll = () => fireEvent.click(screen.getByRole('button', { name: 'Collapse all sections' }));
  const isOpen = (id: string) => screen.getByTestId(`nav-section-toggle-${id}`).getAttribute('aria-expanded');

  it('leaves the area of the open page open', () => {
    render(<Sidebar currentPath="/vulnerabilities" />);
    fireEvent.click(screen.getByTestId('nav-section-toggle-backup'));
    collapseAll();
    expect([isOpen('security'), isOpen('backup')]).toEqual(['true', 'false']);
  });

  it('opens nothing when the open page is pinned', () => {
    render(<Sidebar currentPath="/scripts" />);
    collapseAll();
    expect(isOpen('fleet-management')).toBe('false');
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

describe('Settings', () => {
  it.each(['/settings', '/settings/users', '/integrations', '/integrations/psa'])('is lit on %s', (path) => {
    render(<Sidebar currentPath={path} />);
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('the logo', () => {
  it('stays mounted while the menu is collapsed, so it is not measured again on every hover', () => {
    localStorage.setItem('sidebar-mode', 'hover');
    const { container } = render(<Sidebar currentPath="/" />);
    const menu = container.querySelector('aside')!;
    for (let i = 0; i < 3; i += 1) { fireEvent.mouseEnter(menu); fireEvent.mouseLeave(menu); }
    expect(h.brandMounts).toBe(1);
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

  it('marks the open page once: on its pin when it has one, else on its area', () => {
    const lit = (path: string) => {
      const { container, unmount } = render(<Sidebar currentPath={path} />);
      const names = Array.from(container.querySelectorAll('nav a.bg-primary, nav [data-active]'))
        .map((el) => el.getAttribute('href') ?? el.getAttribute('data-testid'));
      unmount();
      return names;
    };
    expect(lit('/scripts')).toEqual(['/scripts']);
    expect(lit('/vulnerabilities')).toEqual(['nav-section-rail-security']);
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

// The menu once had one text style for everything: headings, links and areas
// were the same weight and colour, so a heading read as a small link.
describe('type roles', () => {
  const cls = (el: Element | null | undefined) => (el as HTMLElement).className;

  it('sets group headings apart from the links under them by weight and by tone', () => {
    const s = useRecentsStore.getState();
    s.hydrate('u1');
    s.recordDevice({ id: 'd1', name: 'dev1' });
    render(<Sidebar currentPath="/dns-security" />);
    const headings = [
      screen.getByText('Pinned'),
      screen.getByTestId('sidebar-recent-toggle'),
      screen.getByTestId('nav-heading-respond'),
    ];
    for (const heading of headings) {
      expect(cls(heading)).toMatch(/\btext-xs\b/);
      expect(cls(heading)).toMatch(/\bfont-semibold\b/);
      expect(cls(heading)).toMatch(/\btext-muted-foreground\b/);
    }
    const page = screen.getByRole('link', { name: 'CIS Benchmarks' });
    expect(cls(page)).toMatch(/\bfont-normal\b/);
    expect(cls(page)).toMatch(/(^|\s)text-foreground(\s|$)/);
  });

  it('breaks the line at every heading: each group of pages hangs on its own', () => {
    render(<Sidebar currentPath="/dns-security" />);
    const security = screen.getByTestId('nav-section-security');
    const lines = security.querySelectorAll('[data-nav-line]');
    // Overview, Respond, Protect, Comply.
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line.querySelector('[data-testid^="nav-heading-"]')).toBeNull();
    // The heading stands at the outer edge, level with Pinned and Recent, not over the page names.
    const heading = cls(screen.getByTestId('nav-heading-respond'));
    expect(heading).not.toMatch(/\bpl-11\b/);
    expect(cls(screen.getByRole('link', { name: 'CIS Benchmarks' }))).toMatch(/\bpl-11\b/);
  });

  it('makes an area header the strongest text at rest, open or shut, so it never reads as a page', () => {
    render(<Sidebar currentPath="/dns-security" />);
    for (const id of ['security', 'backup']) {
      const header = cls(screen.getByTestId(`nav-section-toggle-${id}`));
      expect(header).toMatch(/\bfont-semibold\b/);
      expect(header).toMatch(/(^|\s)text-foreground(\s|$)/);
    }
    expect(cls(screen.getByRole('link', { name: 'Alerts' }))).toMatch(/\bfont-medium\b/);
    // One size for every row: the levels differ by weight, tone and place.
    for (const row of document.querySelectorAll('[data-nav-row]')) expect(cls(row)).toContain('text-[13px]');
  });

  it('keeps the approvals count readable on the open page', async () => {
    h.fetchWithAuth.mockImplementation(async (url: string) =>
      (url === '/approvals/pending/count'
        ? { ok: true, status: 200, json: async () => ({ count: 3 }) }
        : { ok: false, status: 404, json: async () => ({}) }) as Response);
    const view = render(<Sidebar currentPath="/approvals" />);
    expect(cls(await screen.findByLabelText('3 pending approvals'))).toMatch(/\btext-primary-foreground\b/);
    view.unmount();
    render(<Sidebar currentPath="/" />);
    expect(cls(await screen.findByLabelText('3 pending approvals'))).toMatch(/\btext-warning-ink\b/);
  });

  it('gives a cut-off name its full text as a tooltip, and a name that fits none', () => {
    render(<Sidebar currentPath="/" />);
    const link = screen.getByRole('link', { name: 'Devices & Assets' });
    const label = link.querySelector('[data-nav-label]')!;
    fireEvent.mouseEnter(link);
    expect(link).not.toHaveAttribute('title');
    Object.defineProperty(label, 'scrollWidth', { value: 200, configurable: true });
    Object.defineProperty(label, 'clientWidth', { value: 120, configurable: true });
    fireEvent.mouseEnter(link);
    expect(link).toHaveAttribute('title', 'Devices & Assets');
  });
});

describe('pinning the open page', () => {
  it('leaves its area open under the pointer', async () => {
    render(<Sidebar currentPath="/vulnerabilities" />);
    const toggle = screen.getByTestId('nav-section-toggle-security');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Pin Vulnerabilities' }));
    await waitFor(() => expect(h.save).toHaveBeenCalled());
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('does not write that choice down: the next visit follows the pin', async () => {
    const goTo = (path: string) => act(() => {
      window.history.pushState({}, '', path);
      document.dispatchEvent(new Event('astro:after-swap'));
    });
    render(<Sidebar currentPath="/vulnerabilities" />);
    fireEvent.click(screen.getByRole('button', { name: 'Pin Vulnerabilities' }));
    await waitFor(() => expect(h.save).toHaveBeenCalled());
    expect(localStorage.getItem('sidebar-sections')).toBeNull();
    try {
      goTo('/alerts');
      goTo('/vulnerabilities');
      expect(screen.getByTestId('nav-section-toggle-security')).toHaveAttribute('aria-expanded', 'false');
    } finally {
      window.history.pushState({}, '', '/');
    }
  });
});

describe('the approvals count that could not be read', () => {
  const answerCount = (count: () => Promise<Response> | Response) =>
    h.fetchWithAuth.mockImplementation(async (url: string) =>
      (url === '/approvals/pending/count' ? count() : { ok: false, status: 404, json: async () => ({}) } as Response));
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it.each([
    ['the server fails', () => ({ ok: false, status: 500, json: async () => ({}) }) as Response],
    ['the network fails', () => Promise.reject(new TypeError('offline'))],
  ])('says so when %s, instead of looking like none waiting', async (_name, count) => {
    answerCount(count);
    render(<Sidebar currentPath="/" />);
    const mark = await screen.findByLabelText('Could not check for approvals');
    expect(mark.closest('a')).toHaveAttribute('href', '/approvals');
  });

  it.each([403, 404])('stays quiet on %i: this user or server has no count to show', async (status) => {
    answerCount(() => ({ ok: false, status, json: async () => ({}) }) as Response);
    render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledWith('/approvals/pending/count'));
    await Promise.resolve();
    expect(screen.queryByLabelText('Could not check for approvals')).toBeNull();
  });

  it('shows nothing when none are waiting', async () => {
    answerCount(() => ({ ok: true, status: 200, json: async () => ({ count: 0 }) }) as Response);
    render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledWith('/approvals/pending/count'));
    await Promise.resolve();
    expect(screen.queryByLabelText('Could not check for approvals')).toBeNull();
  });
});

describe('the pinning hint', () => {
  const HINT = 'Point to a page below to pin it.';

  it('explains pins until the user has pinned or unpinned a page', async () => {
    render(<Sidebar currentPath="/" />);
    const group = screen.getByTestId('sidebar-pinned');
    expect(within(group).getByText(HINT)).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('button', { name: 'Unpin Scripts' }));
    await waitFor(() => expect(screen.queryByText(HINT)).toBeNull());
  });

  it('is gone for a user with a saved list', () => {
    h.user.preferences = { navPins: ['/scripts'] };
    render(<Sidebar currentPath="/" />);
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('keeps the group, with the hint, for a user who unpinned everything', () => {
    h.user.preferences = { navPins: [] };
    render(<Sidebar currentPath="/" />);
    expect(within(screen.getByTestId('sidebar-pinned')).getByText(HINT)).toBeInTheDocument();
  });

  it('is not drawn for a user with no page to pin', () => {
    h.user.permissions = [];
    try {
      render(<Sidebar currentPath="/" />);
      expect(screen.queryByTestId('sidebar-pinned')).toBeNull();
    } finally {
      h.user.permissions = [{ resource: '*', action: '*' }];
    }
  });
});
