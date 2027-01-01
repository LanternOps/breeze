// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnrichedPortalDevice } from '@breeze/shared';
import type { HardwareLifecycleSummary } from '@breeze/shared';

vi.mock('@/lib/api', () => ({
  publicApiPath: (path: string) => `/api/v1${path}`,
  portalApi: {
    generateReport: vi.fn(),
    getHardwareLifecycleLatest: vi.fn(),
  },
}));

import { DevicesPage } from './DevicesPage';

const laptop: EnrichedPortalDevice = {
  id: 'd-1',
  hostname: 'laptop-01',
  displayName: 'Front desk laptop',
  osType: 'macos',
  osVersion: '15.1',
  status: 'online',
  lastSeenAt: 'Sep 3, 2026, 11:55 AM UTC',
  lastPatchAt: null,
  protection: 'protected',
  encryption: 'encrypted',
  lastBackupAt: null,
  warrantyEndsAt: null,
};

const summary: HardwareLifecycleSummary = {
  rows: [],
  other: [],
  recommendations: [],
  replaceAgeYears: 4,
  serverReplaceAgeYears: 5,
} as unknown as HardwareLifecycleSummary;

const lifecycle = { run: { id: 'run-1', generatedAt: 'Sep 15, 2026, 8:26 PM' }, summary, contact: { name: 'Sam Lee', email: 'support@example.com' }, failed: false };

beforeEach(() => {
  // jsdom has no layout; DeviceList's landing effect calls this on the row.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  window.location.hash = '';
});

describe('DevicesPage', () => {
  it('renders the plain device register with no tab bar when lifecycle is off', () => {
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={null} />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Devices' })).toBeInTheDocument();
    expect(screen.getByText('Front desk laptop')).toBeInTheDocument();
  });

  it('shows a Devices / Hardware lifecycle tab bar and opens on Devices by default', () => {
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Devices' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Hardware lifecycle' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText('Front desk laptop')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Hardware lifecycle' })).toBeNull();
  });

  it('opens on the lifecycle tab when the URL hash is #lifecycle', () => {
    window.location.hash = 'lifecycle';
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    expect(screen.getByRole('tab', { name: 'Hardware lifecycle' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: 'Hardware lifecycle' })).toBeInTheDocument();
    expect(screen.queryByText('Front desk laptop')).toBeNull();
  });

  it('switches tabs on click and writes the choice to the hash', () => {
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Hardware lifecycle' }));
    expect(window.location.hash).toBe('#lifecycle');
    expect(screen.getByRole('heading', { name: 'Hardware lifecycle' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Devices' }));
    expect(window.location.hash).toBe('#devices');
    expect(screen.getByText('Front desk laptop')).toBeInTheDocument();
  });

  it('follows a hash change to a device id back to the register (lifecycle row link)', () => {
    window.location.hash = 'lifecycle';
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    expect(screen.queryByText('Front desk laptop')).toBeNull();
    act(() => {
      window.location.hash = 'd-1';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByRole('tab', { name: 'Devices' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Front desk laptop')).toBeInTheDocument();
  });
});

describe('DevicesPage header ownership', () => {
  it('owns the single H1 and lets the tab panels drop their own page headers', () => {
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Devices');
    expect(screen.getByTestId('portal-devices-export')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Hardware lifecycle' }));
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: 'Hardware lifecycle' })).toBeInTheDocument();
    expect(screen.getByTestId('lifecycle-refresh')).toBeInTheDocument();
  });
});

describe('DevicesPage tab-row action', () => {
  it('keeps Export CSV on the tab row (not an orphan toolbar) and only on the register tab', () => {
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    const tabs = screen.getByTestId('devices-tabs');
    expect(tabs).toContainElement(screen.getByTestId('portal-devices-export'));
    fireEvent.click(screen.getByRole('tab', { name: 'Hardware lifecycle' }));
    expect(screen.queryByTestId('portal-devices-export')).toBeNull();
  });
});

describe('DevicesPage tab focus and history', () => {
  it('styles tab focus with the portal ring instead of the browser default box', () => {
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    const cls = screen.getByRole('tab', { name: 'Devices' }).className;
    expect(cls).toContain('focus-visible:outline-none');
    expect(cls).toContain('focus-visible:ring-2');
  });

  it('records the tab in history without a fragment navigation (which would flash a focus box)', () => {
    window.history.replaceState(null, '', '/');
    const push = vi.spyOn(window.history, 'pushState');
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Hardware lifecycle' }));
    expect(push).toHaveBeenCalledWith(null, '', '#lifecycle');
    expect(screen.getByRole('tab', { name: 'Hardware lifecycle' })).toHaveAttribute('aria-selected', 'true');
    push.mockRestore();
  });

  // The view-transition router ignores "back" to an entry whose state is null:
  // the address would change and the page would not.
  it("keeps the router's history state on a tab click and on a click on a computer in the plan", () => {
    window.history.replaceState({ index: 4 }, '', '/');
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Hardware lifecycle' }));
    expect(window.location.hash).toBe('#lifecycle');
    expect(window.history.state).toEqual({ index: 4 });

    // What the browser does with a link it follows itself: an entry without state.
    act(() => {
      window.history.pushState(null, '', '#d-1');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByRole('tab', { name: 'Devices' })).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#d-1');
    expect(window.history.state).toEqual({ index: 4 });
    window.history.replaceState(null, '', '/');
  });
});

describe('DevicesPage hardware lifecycle tab content', () => {
  it('says whom to contact about the plan', () => {
    window.location.hash = 'lifecycle';
    render(<DevicesPage devices={[laptop]} error={null} lifecycle={lifecycle} />);
    expect(screen.getByTestId('lifecycle-closing')).toHaveTextContent('Sam Lee (support@example.com)');
  });

  it('a plan that failed to load is not shown as never made', () => {
    window.location.hash = 'lifecycle';
    render(<DevicesPage devices={[laptop]} error={null}
      lifecycle={{ run: null, summary: null, contact: null, failed: true }} />);
    expect(screen.queryByText(/have not generated/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
