// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashboardTiles, DashboardUnavailable } from './DashboardTiles';
import { withBase } from '@/lib/basePath';
import type { BackupTileDto, DashboardDto } from '@breeze/shared';

const BACKUP_TILE: BackupTileDto = {
  status: 'not_configured',
  completedAt: null,
  verificationType: null,
  configured: 0,
  total: 10,
  asOf: '2026-09-02T12:00:00.000Z',
};

const dashboard: DashboardDto = {
  asOf: '2026-09-02T12:00:00.000Z',
  timezone: 'America/Denver',
  securityScore: {
    status: 'ok',
    score: 82,
    band: 'strong',
    delta30d: 4,
    capturedAt: '2026-09-02T11:00:00.000Z',
  },
  devicesProtected: {
    status: 'ok',
    protected: 8,
    unprotected: 1,
    unknown: 1,
    total: 10,
    asOf: '2026-09-02T12:00:00.000Z',
  },
  patchesApplied: {
    status: 'ok',
    applied: 41,
    devicesWithOutstandingCritical: 2,
    month: '2026-09',
    timezone: 'America/Denver',
    asOf: '2026-09-02T12:00:00.000Z',
  },
  backup: BACKUP_TILE,
  support: {
    status: 'ok',
    openTickets: 3,
    averageFirstResponseMinutes: 25,
    sampleSize: 2,
    month: '2026-09',
    timezone: 'America/Denver',
    asOf: '2026-09-02T12:00:00.000Z',
  },
  actionItems: {
    status: 'ok',
    count: 2,
    topIssues: ['Disk encryption'],
    asOf: '2026-09-02T12:00:00.000Z',
  },
  awaitingYou: {
    status: 'ok',
    proposals: 1,
    invoices: 2,
    asOf: '2026-09-02T12:00:00.000Z',
  },
};

const tiles = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-testid^="portal-dashboard-tile-"]'));

afterEach(() => {
  vi.useRealTimers();
});

describe('DashboardTiles', () => {
  it('renders every tile with stable data-testids', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    expect(screen.getByTestId('portal-dashboard-tile-security').textContent).toContain('82');
    expect(screen.getByTestId('portal-dashboard-tile-devices').textContent).toContain('8 of 10');
    expect(screen.getByTestId('portal-dashboard-tile-patches').textContent).toContain('41');
    expect(screen.getByTestId('portal-dashboard-tile-support').textContent).toContain('3');
    expect(screen.getByTestId('portal-dashboard-tile-action-items').textContent).toContain('2');
    expect(screen.getByTestId('portal-dashboard-tile-awaiting-you')).toBeTruthy();
    expect(screen.getByTestId('portal-dashboard-tile-backup')).toBeTruthy();
  });

  it('rules the ledger with hairlines instead of boxing each tile', () => {
    const { container } = render(<DashboardTiles dashboard={dashboard} />);
    const rendered = tiles(container);
    expect(rendered).toHaveLength(7);
    for (const tile of rendered) {
      // `border` (all four sides) plus a radius is the boxed-card default the
      // Guest Ledger refuses; `border-y` / `divide-y` rules are the world.
      expect(tile.className).not.toMatch(/(^|\s)border(\s|$)/);
      expect(tile.className).not.toContain('rounded-lg');
    }
  });

  it('leads with the awaiting-you statement and links the counts', () => {
    const { container } = render(<DashboardTiles dashboard={dashboard} />);
    expect(tiles(container)[0].getAttribute('data-testid')).toBe(
      'portal-dashboard-tile-awaiting-you',
    );

    const awaiting = screen.getByTestId('portal-dashboard-tile-awaiting-you');
    expect(within(awaiting).getByRole('link', { name: '1 proposal' }).getAttribute('href')).toContain(
      '/quotes',
    );
    expect(within(awaiting).getByRole('link', { name: '2 invoices' }).getAttribute('href')).toContain(
      '/invoices',
    );
    expect(awaiting.textContent).toContain('are waiting for you');
  });

  it('counts agreements awaiting the user\'s signature in the awaiting-you line', () => {
    const agreements = [
      { id: 'a1', name: 'MSA', templateName: 'MSA', status: 'sent' as const, sentAt: null, expiresAt: '2026-11-10T00:00:00.000Z', canSign: true },
      // On the recipient list of someone else: not the user's to sign, so not "waiting on you".
      { id: 'a2', name: 'DPA', templateName: 'DPA', status: 'sent' as const, sentAt: null, expiresAt: '2026-11-10T00:00:00.000Z', canSign: false },
    ];
    render(
      <DashboardTiles
        dashboard={{ ...dashboard, awaitingYou: { ...dashboard.awaitingYou, proposals: 0, invoices: 0 } }}
        agreements={agreements}
      />,
    );
    const awaiting = screen.getByTestId('portal-dashboard-tile-awaiting-you');
    expect(awaiting.textContent).not.toContain('Nothing is waiting on you.');
    expect(within(awaiting).getByRole('link', { name: '1 agreement' }).getAttribute('href')).toContain('/agreements');
    expect(awaiting.textContent).toContain('1 agreement is waiting for you.');
  });

  it('joins three kinds of waiting item with commas and "and"', () => {
    const agreements = [
      { id: 'a1', name: 'MSA', templateName: 'MSA', status: 'sent' as const, sentAt: null, expiresAt: '2026-11-10T00:00:00.000Z', canSign: true },
    ];
    render(<DashboardTiles dashboard={dashboard} agreements={agreements} />);
    const awaiting = screen.getByTestId('portal-dashboard-tile-awaiting-you');
    expect(awaiting.textContent).toContain('1 proposal, 2 invoices and 1 agreement are waiting for you.');
  });

  it('renders the agreements-to-sign card under the page heading, not above it', () => {
    const agreements = [
      { id: 'a1', name: 'MSA', templateName: 'MSA', status: 'sent' as const, sentAt: null, expiresAt: '2026-11-10T00:00:00.000Z', canSign: true },
    ];
    render(<DashboardTiles dashboard={dashboard} agreements={agreements} />);
    const heading = screen.getByRole('heading', { level: 1, name: 'Dashboard' });
    const card = screen.getByTestId('dashboard-agreements-awaiting');
    expect(heading.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('dates the agreements card in the dashboard org zone, not the SSR runtime zone (#10291)', () => {
    const agreements = [
      { id: 'a1', name: 'MSA', templateName: 'MSA', status: 'sent' as const, sentAt: null, expiresAt: '2026-11-10T06:59:59.999Z', canSign: true },
    ];
    render(<DashboardTiles dashboard={dashboard} agreements={agreements} />); // dashboard.timezone = America/Denver
    expect(screen.getByTestId('dashboard-agreements-awaiting-row-a1').textContent)
      .toContain(`Expires ${new Date(2026, 10, 9).toLocaleDateString()}`);
  });

  it('says so warmly when nothing is awaiting the customer', () => {
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          awaitingYou: { ...dashboard.awaitingYou, proposals: 0, invoices: 0 },
        }}
      />,
    );
    const awaiting = screen.getByTestId('portal-dashboard-tile-awaiting-you');
    expect(awaiting.textContent).toContain('Nothing is waiting on you.');
    expect(within(awaiting).queryByRole('link')).toBeNull();
  });

  it('sets ledger labels in small caps and numeric values in Literata figures', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    const patches = screen.getByTestId('portal-dashboard-tile-patches');

    const label = patches.querySelector('dt');
    expect(label?.textContent).toBe('Patches applied this month');
    expect(label?.className).toContain('uppercase');
    expect(label?.className).toContain('tracking-[0.08em]');
    expect(label?.className).toContain('text-xs');

    const figure = patches.querySelector('.text-figures');
    expect(figure?.textContent).toBe('41');
    expect(figure?.className).toContain('font-display');
  });

  it('gives the reader one headline sentence summarizing the account', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-09-03T12:00:00.000Z'));
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          devicesProtected: {
            ...dashboard.devicesProtected,
            protected: 2,
            unprotected: 0,
            unknown: 0,
            total: 2,
          },
          backup: {
            ...BACKUP_TILE,
            status: 'ok',
            completedAt: '2026-09-02T11:00:00.000Z',
            verificationType: 'automated',
            configured: 2,
          },
        }}
      />,
    );

    expect(
      screen.getByText('All 2 devices have endpoint protection, backups verified yesterday.'),
    ).toBeTruthy();
  });

  it('names the security tile "Endpoint protection", never the Backups page\'s "protected" (#7505)', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    expect(screen.getByTestId('portal-dashboard-tile-devices').textContent).toContain(
      'Endpoint protection',
    );
    expect(screen.queryByText('Devices protected')).toBeNull();
  });

  it('starts the headline with a capital when only the backup clause is stated', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-09-03T12:00:00.000Z'));
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          // Every device's protection is unknown, so the devices clause is skipped.
          devicesProtected: {
            ...dashboard.devicesProtected,
            protected: 0,
            unprotected: 0,
            unknown: 2,
            total: 2,
          },
          backup: {
            ...BACKUP_TILE,
            status: 'ok',
            completedAt: '2026-09-02T11:00:00.000Z',
            verificationType: 'automated',
            configured: 2,
          },
        }}
      />,
    );

    expect(screen.getByText('Backups verified yesterday.')).toBeTruthy();
  });

  it('admits it is still gathering data rather than inventing a headline', () => {
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          securityScore: { ...dashboard.securityScore, status: 'no_data', score: null, band: null, delta30d: null },
          devicesProtected: {
            ...dashboard.devicesProtected,
            status: 'no_data',
            protected: null,
            unprotected: null,
            unknown: null,
            total: null,
          },
        }}
      />,
    );
    expect(
      screen.getByText("We're still gathering data for this account."),
    ).toBeTruthy();
  });

  it('does not describe an entirely unknown fleet as unprotected', () => {
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          devicesProtected: {
            ...dashboard.devicesProtected,
            protected: 0,
            unprotected: 0,
            unknown: 10,
            total: 10,
          },
        }}
      />,
    );

    const deviceTile = screen.getByTestId('portal-dashboard-tile-devices');
    expect(deviceTile.textContent).toContain('Not yet known for all 10 devices');
    expect(deviceTile.textContent).not.toContain('0 of 10');
  });

  it('never rules a blank line when an ok tile arrives without its figure', () => {
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          support: { ...dashboard.support, status: 'ok', openTickets: null },
        }}
      />,
    );
    const supportTile = screen.getByTestId('portal-dashboard-tile-support');
    expect(supportTile.textContent).toContain('Not yet available');
  });

  it('dates the page the way Security and Backups date theirs', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    const stamp = screen.getByText(/^As of /);
    expect(stamp.textContent).toContain('Sep 2, 2026');
    expect(stamp.textContent).toContain('America/Denver');
    expect(stamp.textContent).not.toBe('As of America/Denver.');
    expect(document.body.textContent).not.toContain('Current as of');
  });

  it('keeps the awaiting-you statement on the documented type ramp', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    const statement = screen
      .getByTestId('portal-dashboard-tile-awaiting-you')
      .querySelector('p');
    expect(statement).not.toBeNull();
    expect(statement?.className).not.toMatch(/text-\[/);
    expect(statement?.className).toContain('text-base');
  });

  it('marks a not-configured tile with a status mark, not a grey sentence', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    const backupTile = screen.getByTestId('portal-dashboard-tile-backup');
    expect(backupTile.textContent).toContain('Not set up');
    expect(backupTile.textContent).not.toContain('Backups are not configured');
    // StatusMark = ink dot beside the small-caps text.
    expect(backupTile.querySelector('.rounded-full')).not.toBeNull();
  });

  it('formats a completed backup in the organization timezone', () => {
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          backup: {
            ...BACKUP_TILE,
            status: 'ok',
            completedAt: '2026-09-02T11:00:00.000Z',
            verificationType: 'automated',
            configured: 10,
          },
        }}
      />,
    );

    const backupTile = screen.getByTestId('portal-dashboard-tile-backup');
    expect(backupTile.textContent).toContain('Sep 2, 2026, 05:00 AM (America/Denver)');
    expect(backupTile.textContent).not.toContain('2026-09-02T11:00:00.000Z');
  });

  it('renders plain-language status marks for no-data and stale tiles', () => {
    render(
      <DashboardTiles
        dashboard={{
          ...dashboard,
          devicesProtected: {
            ...dashboard.devicesProtected,
            status: 'no_data',
            protected: null,
            unprotected: null,
            unknown: null,
            total: null,
          },
          patchesApplied: {
            ...dashboard.patchesApplied,
            status: 'stale',
            applied: null,
          },
        }}
      />,
    );

    const devicesTile = screen.getByTestId('portal-dashboard-tile-devices');
    expect(devicesTile.textContent).toContain('Not yet available');
    expect(devicesTile.textContent).not.toContain('No device protection data is available');

    const patchesTile = screen.getByTestId('portal-dashboard-tile-patches');
    expect(patchesTile.textContent).toContain('May be out of date');
    expect(patchesTile.textContent).not.toContain('Data may be stale.');
  });
});

describe('DashboardUnavailable', () => {
  it('speaks concierge instead of leaking the server error', () => {
    render(<DashboardUnavailable supportEmail="help@example.com" />);
    const notice = screen.getByRole('alert');
    expect(notice.textContent).toContain(
      "We couldn't load your dashboard just now. Your IT team can help.",
    );
    expect(screen.getByRole('link', { name: 'help@example.com' }).getAttribute('href')).toBe(
      'mailto:help@example.com',
    );
  });

  it('still reads sensibly when no support address is on file', () => {
    render(<DashboardUnavailable />);
    expect(screen.getByRole('alert').textContent).toContain('Your IT team can help.');
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('DashboardTiles — service delivery row (W04)', () => {
  const withService = (service: NonNullable<DashboardDto['service']>): DashboardDto =>
    ({ ...dashboard, service });

  it('omits the service row entirely when the org has no service tile', () => {
    const without = { ...dashboard };
    delete (without as { service?: unknown }).service;
    render(<DashboardTiles dashboard={without} />);
    expect(screen.queryByTestId('portal-dashboard-tile-service')).toBeNull();
  });

  it('states the 90-day record and the next due item', () => {
    render(<DashboardTiles dashboard={withService({
      status: 'ok', windowDays: 90, deliveredOnTime: 5, deliveredLate: 1,
      missed: 0, nextDue: { name: 'Monthly sign-in log review', dueAt: '2026-10-31' },
      asOf: '2026-10-15T12:00:00.000Z',
    })} />);
    const row = screen.getByTestId('portal-dashboard-tile-service');
    expect(row).toHaveTextContent('5 of 6 on time');
    expect(row).toHaveTextContent('Monthly sign-in log review');
  });

  it('says not yet available rather than 0 of 0 when nothing is scheduled', () => {
    render(<DashboardTiles dashboard={withService({
      status: 'no_data', windowDays: 90, deliveredOnTime: null, deliveredLate: null,
      missed: null, nextDue: null, asOf: '2026-10-15T12:00:00.000Z',
    })} />);
    expect(screen.getByTestId('portal-dashboard-tile-service')).toHaveTextContent('Not yet available');
  });
});

describe('security score rule', () => {
  it('draws the score as a ruled 0–100 bar in the band ink beside the figure', () => {
    render(<DashboardTiles dashboard={dashboard} />);
    const rule = screen.getByTestId('portal-score-rule');
    expect(rule).toHaveAttribute('role', 'img');
    expect(rule.getAttribute('aria-label')).toMatch(/^Score \d+ of 100/);
    const fill = rule.querySelector('[data-testid="portal-score-rule-fill"]');
    expect(fill?.getAttribute('width')).toBe(String(dashboard.securityScore.score));
  });
});

describe('DashboardTiles — backup row gate (#9351)', () => {
  const withoutBackup = (): DashboardDto => {
    const d = { ...dashboard, devicesProtected: { ...dashboard.devicesProtected, protected: 2, unprotected: 0, unknown: 0, total: 2 } };
    delete (d as { backup?: unknown }).backup;
    return d;
  };

  it('omits the backup row when the dashboard carries no backup tile', () => {
    render(<DashboardTiles dashboard={withoutBackup()} />);
    expect(screen.queryByTestId('portal-dashboard-tile-backup')).toBeNull();
  });

  it('headlines devices only when there is no backup tile', () => {
    render(<DashboardTiles dashboard={withoutBackup()} />);
    expect(screen.getByText('All 2 devices have endpoint protection.')).toBeTruthy();
  });
});

describe('DashboardTiles — rows that open their page', () => {
  const ON = { enableSecurity: true, enableTickets: true };
  const full: DashboardDto = {
    ...dashboard,
    backup: { ...BACKUP_TILE, status: 'ok', completedAt: '2026-09-02T11:00:00.000Z', verificationType: 'automated', configured: 10 },
    service: {
      status: 'ok', windowDays: 90, deliveredOnTime: 5, deliveredLate: 1, missed: 0, nextDue: null,
      asOf: '2026-10-15T12:00:00.000Z',
    },
  };
  const linkIn = (tile: string) =>
    within(screen.getByTestId(`portal-dashboard-tile-${tile}`)).queryByRole('link');

  it.each([
    ['devices', 'Endpoint protection', '/security'],
    ['security', 'Security score', '/security'],
    ['backup', 'Last backup verified', '/backups'],
    ['service', 'Service delivered (90 days)', '/service'],
    ['support', 'Support', '/tickets'],
  ])('%s opens the page that holds its figure, named by its label', (tile, label, path) => {
    render(<DashboardTiles dashboard={full} branding={ON} />);
    const link = linkIn(tile);
    expect(link).toHaveAccessibleName(label);
    expect(link?.getAttribute('href')).toBe(withBase(path));
    // The whole ruled line takes the tap, not only the small label.
    expect(link?.className).toContain('after:absolute');
    expect(screen.getByTestId(`portal-dashboard-tile-${tile}`).className).toContain('relative');
  });

  it('links nothing to a page that is switched off', () => {
    render(<DashboardTiles dashboard={full} branding={{ enableSecurity: false, enableTickets: false }} />);
    for (const tile of ['devices', 'security', 'support']) expect(linkIn(tile)).toBeNull();
  });

  it('reads an absent switch the way the menu does: Security off, Support on', () => {
    render(<DashboardTiles dashboard={full} branding={{}} />);
    expect(linkIn('security')).toBeNull();
    expect(linkIn('support')?.getAttribute('href')).toBe(withBase('/tickets'));
  });

  it('without the switches, links only what the dashboard itself proves is on', () => {
    // The API sends the backup and service tiles only when their page is on.
    render(<DashboardTiles dashboard={full} />);
    expect(linkIn('backup')?.getAttribute('href')).toBe(withBase('/backups'));
    expect(linkIn('service')?.getAttribute('href')).toBe(withBase('/service'));
    for (const tile of ['devices', 'security', 'support']) expect(linkIn(tile)).toBeNull();
  });

  it('does not link a figure that no page lists', () => {
    // The Security page shows neither the action items nor the patches applied this month.
    render(<DashboardTiles dashboard={full} branding={ON} />);
    expect(linkIn('action-items')).toBeNull();
    expect(linkIn('patches')).toBeNull();
  });

  it('does not link a row that has no figure to open', () => {
    render(
      <DashboardTiles
        dashboard={{ ...full, backup: BACKUP_TILE, support: { ...full.support, openTickets: null } }}
        branding={ON}
      />,
    );
    expect(linkIn('backup')).toBeNull();
    expect(linkIn('support')).toBeNull();
  });
});
