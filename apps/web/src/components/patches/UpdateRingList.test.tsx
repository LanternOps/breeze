import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

import UpdateRingList, { type UpdateRingItem } from './UpdateRingList';

function makeRing(overrides: Partial<UpdateRingItem> = {}): UpdateRingItem {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    name: 'Ring A',
    enabled: true,
    ringOrder: 1,
    deferralDays: 0,
    deadlineDays: null,
    gracePeriodHours: 4,
    ...overrides,
  };
}

/** The ring in the table; a phone's card shows the same. */
const row = ({ id }: Pick<UpdateRingItem, 'id'>) => screen.getByTestId(`update-rings-table-row-${id}`);

describe('UpdateRingList auto-approve column', () => {
  it('summarizes auto-approve as badges: OS severities, third-party, or Manual', () => {
    const ringA = makeRing({
      id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      name: 'Ring A',
      autoApprove: {
        enabled: true,
        severities: ['critical', 'important'],
        deferralDays: 0,
        thirdPartyApps: true,
        thirdPartyDeferralDays: null,
      },
    });
    const ringB = makeRing({
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      name: 'Ring B',
      ringOrder: 2,
      autoApprove: {
        enabled: false,
        severities: ['critical'],
        deferralDays: 0,
        thirdPartyApps: true,
        thirdPartyDeferralDays: null,
      },
    });
    const ringC = makeRing({
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      name: 'Ring C',
      ringOrder: 3,
      autoApprove: {
        enabled: true,
        severities: [],
        deferralDays: 0,
        thirdPartyApps: true,
        thirdPartyDeferralDays: 3,
      },
    });

    render(<UpdateRingList rings={[ringA, ringB, ringC]} />);

    // Ring A: OS severities badge + third-party badge.
    const osBadge = within(row(ringA)).getByTestId(`ring-badge-os-${ringA.id}`);
    expect(osBadge.textContent).toContain('Critical');
    expect(osBadge.textContent).toContain('Important');
    expect(within(row(ringA)).getByTestId(`ring-badge-third-party-${ringA.id}`)).toBeTruthy();

    // Ring B: auto-approve disabled → no badges, Manual label instead.
    expect(screen.queryByTestId(`ring-badge-os-${ringB.id}`)).toBeNull();
    expect(screen.queryByTestId(`ring-badge-third-party-${ringB.id}`)).toBeNull();
    expect(within(row(ringB)).getByText('Manual')).toBeTruthy();

    // Ring C: third-party only — an empty severity list means no OS badge.
    expect(screen.queryByTestId(`ring-badge-os-${ringC.id}`)).toBeNull();
    expect(within(row(ringC)).getByTestId(`ring-badge-third-party-${ringC.id}`)).toBeTruthy();
  });

  const plainRing = makeRing({ id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', name: 'Ring D' });

  it('renders the auto-approve header column', () => {
    render(<UpdateRingList rings={[plainRing]} />);
    expect(screen.getByRole('columnheader', { name: 'Auto-approve' })).toBeTruthy();
  });

  it('says that there are no rings', () => {
    render(<UpdateRingList rings={[]} />);
    expect(screen.getByTestId('update-rings-empty')).toHaveTextContent('No update rings found.');
  });

  it('a search without a match is not "no rings", and can be cleared', () => {
    render(<UpdateRingList rings={[plainRing]} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search rings...' }), { target: { value: 'nothing like it' } });
    expect(screen.queryByTestId('update-rings-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('update-rings-state-clear-filters'));
    expect(row(plainRing)).toHaveTextContent(plainRing.name);
  });

  it('shows the last page when the one on screen is gone', () => {
    const rings = Array.from({ length: 51 }, (_, i) => ({ ...plainRing, id: `r${i}`, name: `Ring ${i}` }));
    const { rerender } = render(<UpdateRingList rings={rings} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(row({ id: 'r50' })).toBeTruthy();
    rerender(<UpdateRingList rings={rings.slice(0, 50)} />);
    expect(row({ id: 'r0' })).toBeTruthy();
  });
});

describe('UpdateRingList application-rules badge (#8187)', () => {
  it('shows the rule count when a ring carries application rules, and nothing otherwise', () => {
    render(
      <UpdateRingList
        rings={[
          makeRing({
            id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            name: 'Ring A',
            appRules: [
              { source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' },
              { source: 'third_party', packageId: 'VideoLAN.VLC', action: 'pin', pinnedVersion: '3.0.20' },
            ],
          }),
          makeRing({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Ring B', ringOrder: 2, appRules: [] }),
        ]}
      />
    );
    expect(within(row({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })).getByTestId('ring-app-rules-badge')).toHaveTextContent('2 app rules');
    expect(within(row({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' })).queryByTestId('ring-app-rules-badge')).toBeNull();
  });
});

describe('UpdateRingList feature-updates badge', () => {
  it('names the Windows version of a pinned release, since 22H2 exists for both 10 and 11', () => {
    const pinned = makeRing({
      featureUpdates: { mode: 'pin', product: 'windows-10', targetVersion: '22H2' },
    });

    render(<UpdateRingList rings={[pinned]} />);

    const badges = screen.getAllByTestId('ring-feature-updates-badge');
    expect(badges.length).toBeGreaterThan(0);
    for (const badge of badges) expect(badge).toHaveTextContent('Feature updates: Windows 10 22H2');
  });

  it('shows no badge for a ring that blocks feature updates', () => {
    render(<UpdateRingList rings={[makeRing({ featureUpdates: { mode: 'block' } })]} />);
    expect(screen.queryByTestId('ring-feature-updates-badge')).toBeNull();
  });
});

describe('UpdateRingList held indefinitely column (#13079)', () => {
  it('links a count to the patches it counts, and says what it counts', () => {
    const ring = makeRing({ heldIndefinitely: { patchCount: 5, deviceCount: 3 } });
    render(<UpdateRingList rings={[ring]} />);

    const link = within(row(ring)).getByRole('link', { name: /5 held indefinitely in Ring A \(devices waiting: 3\)/ });
    expect(link).toHaveTextContent('5');
    expect(link).toHaveAttribute('href', `#patches&held=${ring.id}`);
  });

  it('tells nothing held from a count that is not known', () => {
    const none = makeRing({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Ring Zero', heldIndefinitely: { patchCount: 0, deviceCount: 0 } });
    const unknown = makeRing({ id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Ring Unread' });
    render(<UpdateRingList rings={[none, unknown]} />);

    const column = screen.getAllByRole('columnheader').findIndex((th) => th.textContent === 'Held indefinitely');
    const cell = (ring: UpdateRingItem) => within(row(ring)).getAllByRole('cell')[column];
    expect(cell(none)).toHaveTextContent(/^0$/);
    expect(cell(unknown)).toHaveTextContent(/^—Not reported$/);
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('UpdateRingList columns', () => {
  it('has no Compliance column: no answer brings a value for it', () => {
    render(<UpdateRingList rings={[makeRing()]} />);
    expect(screen.queryByRole('columnheader', { name: 'Compliance' })).toBeNull();
    expect(within(row(makeRing())).getAllByRole('cell')).toHaveLength(screen.getAllByRole('columnheader').length);
  });

  it('writes the date of the last change in the language of the console', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<UpdateRingList rings={[makeRing({ updatedAt: '2026-10-05T12:00:00.000Z' })]} />);
      expect(row(makeRing())).toHaveTextContent('5.10.2026');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('UpdateRingList: a ring that no policy uses (#15182)', () => {
  it('says that it installs nothing and links to the policies; not when that is unknown', () => {
    const { rerender } = render(<UpdateRingList rings={[makeRing({ usedByPolicy: false })]} />);
    expect(within(row(makeRing())).getByTestId('ring-without-policy')).toHaveTextContent('No policy uses this ring, so it does not install anything.');
    expect(within(row(makeRing())).getByRole('link', { name: 'Choose a policy' })).toHaveAttribute('href', '/configuration-policies');
    for (const usedByPolicy of [true, undefined]) {
      rerender(<UpdateRingList rings={[makeRing({ usedByPolicy, deviceCount: 0 })]} />);
      expect(screen.queryByTestId('ring-without-policy')).toBeNull();
    }
  });
});
