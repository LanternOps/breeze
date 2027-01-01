import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FindingSourceNote } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useAuthStore } from '@/stores/auth';

const claims = vi.hoisted(() => ({ scope: 'partner' as 'partner' | 'organization' | null }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () =>
    claims.scope === null ? { status: 'unresolved' } : { status: 'resolved', claims: { scope: claims.scope, orgId: null, partnerId: null } },
}));

import { FindingSourceNotes, FindingsEmpty } from './FindingSourceNotes';

const SYNCED = '2026-12-01T10:00:00.000Z';
const source = (name: string, over: Partial<FindingSourceNote> = {}): FindingSourceNote => ({
  source: name, connected: true, lastSyncAt: SYNCED, stale: false, partial: false, hiddenDisconnected: 0, ...over,
});
const BREEZE = source('breeze', { lastSyncAt: null });
/** What a person gets who may not read the connections themselves. */
const unread = { lastSyncAt: null, stale: null, partial: null };

const signIn = (...permissions: Array<{ resource: string; action: string }>) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions } } as never);

const text = (testId: string) => screen.getByTestId(testId).textContent;
const notes = (sources: FindingSourceNote[], over: { siteLimited?: boolean; onShowDisconnected?: () => void } = {}) =>
  render(<FindingSourceNotes sources={sources} siteLimited={over.siteLimited ?? false} onShowDisconnected={over.onShowDisconnected ?? (() => {})} />);
const empty = (sources: FindingSourceNote[], filtered = false) => render(<FindingsEmpty sources={sources} filtered={filtered} />);
const title = () => screen.getByRole('heading').textContent;
const description = () => text('findings-empty-sources');

beforeEach(() => {
  claims.scope = 'partner';
  signIn({ resource: 'organizations', action: 'read' });
});
afterEach(cleanup);

describe('all sources fine', () => {
  it('says nothing above the list', () => {
    const { container } = notes([BREEZE, source('sentinelone')]);
    expect(container).toBeEmptyDOMElement();
  });

  it('names what an empty list looked at', () => {
    empty([BREEZE, source('sentinelone')]);
    expect(title()).toBe('No open threats');
    expect(description()).toBe('Sources: Breeze scans, SentinelOne.');
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('one stale', () => {
  it('says since when', () => {
    notes([BREEZE, source('huntress', { stale: true })]);
    expect(text('findings-notes')).toBe(`Breeze last read Huntress on ${formatDateTime(SYNCED)}. Newer threats can be missing.`);
  });

  it('says that it was never read', () => {
    notes([source('huntress', { stale: true, lastSyncAt: null })]);
    expect(text('findings-notes')).toBe('Breeze has not read Huntress yet. Its threats can be missing.');
  });

  it('does not make an empty list sound sure', () => {
    empty([BREEZE, source('huntress', { stale: true })]);
    expect(title()).toBe('No open threats to show');
    expect(description()).toBe(
      `Sources: Breeze scans, Huntress. Breeze last read Huntress on ${formatDateTime(SYNCED)}. Newer threats can be missing.`,
    );
  });
});

describe('one disconnected', () => {
  it('counts its older findings', () => {
    notes([BREEZE, source('sentinelone', { connected: false, hiddenDisconnected: 12 })]);
    expect(text('findings-notes')).toBe('SentinelOne is disconnected. 12 older findings are not shown. Show them.');
  });

  it('counts one', () => {
    notes([source('sentinelone', { connected: false, hiddenDisconnected: 1 })]);
    expect(text('findings-notes')).toBe('SentinelOne is disconnected. 1 older finding is not shown. Show it.');
  });

  it('has nothing to show without older findings', () => {
    notes([BREEZE, source('sentinelone', { connected: false })]);
    expect(text('findings-notes')).toBe('SentinelOne is disconnected.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('is not also called out of date', () => {
    notes([source('sentinelone', { connected: false, stale: true })]);
    expect(text('findings-notes')).toBe('SentinelOne is disconnected.');
  });

  it('is not among what an empty list looked at', () => {
    empty([BREEZE, source('huntress'), source('sentinelone', { connected: false, hiddenDisconnected: 12 })]);
    expect(title()).toBe('No open threats to show');
    expect(description()).toBe('Sources: Breeze scans, Huntress. SentinelOne is disconnected. 12 older findings are not shown.');
  });

  it('Show them calls back once', () => {
    const show = vi.fn();
    notes([source('sentinelone', { connected: false, hiddenDisconnected: 3 }), source('huntress', { connected: false })], { onShowDisconnected: show });
    fireEvent.click(screen.getByRole('button', { name: 'Show them.' }));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith();
  });

  it('counts the findings of a source whose connection the person may not see', () => {
    notes([source('sentinelone', { ...unread, connected: null, hiddenDisconnected: 2 })]);
    expect(text('findings-notes')).toBe('SentinelOne: 2 older findings are not shown. Show them.');
  });
});

it('one partial: an empty list says that it does not have everything', () => {
  empty([BREEZE, source('bitdefender', { partial: true })]);
  expect(title()).toBe('No open threats to show');
  expect(description()).toBe('Sources: Breeze scans, Bitdefender GravityZone. Breeze gets only part of the threats of Bitdefender GravityZone.');
});

it('one the viewer may not see: an empty list says so', () => {
  empty([BREEZE, source('sentinelone', { ...unread, connected: null })]);
  expect(title()).toBe('No open threats to show');
  expect(description()).toBe('Sources: Breeze scans. You cannot see whether SentinelOne is connected.');
  expect(screen.queryByRole('link')).toBeNull();
});

it('one whose sync the viewer may not see: an empty list says so, and not that all is well', () => {
  empty([BREEZE, source('huntress', unread)]);
  expect(title()).toBe('No open threats to show');
  expect(description()).toBe('Sources: Breeze scans, Huntress. You cannot see whether Breeze has read everything from Huntress.');
});

it('sources empty: an empty list says that it does not know', () => {
  empty([]);
  expect(title()).toBe('No open threats to show');
  expect(description()).toBe('It is not known which sources this list looked at, so threats can be missing.');
  expect(screen.queryByRole('link')).toBeNull();
});

describe('only Breeze', () => {
  it('links to Integrations', () => {
    empty([BREEZE]);
    expect(title()).toBe('No open threats');
    expect(description()).toBe('Sources: Breeze scans. No other source is connected.');
    expect(screen.getByRole('link', { name: 'Open Integrations' })).toHaveAttribute('href', '/integrations#security');
  });

  it('links also while the others are disconnected', () => {
    empty([BREEZE, source('sentinelone', { connected: false })]);
    expect(title()).toBe('No open threats to show');
    expect(description()).toBe('Sources: Breeze scans. SentinelOne is disconnected.');
    expect(screen.getByRole('link', { name: 'Open Integrations' })).toBeInTheDocument();
  });

  it.each([
    ['without the right', 'partner', []],
    ['of one organization', 'organization', [{ resource: 'organizations', action: 'read' }]],
    ['not known yet', null, [{ resource: 'organizations', action: 'read' }]],
  ] as const)('Integrations is linked only for a viewer who can open it: %s', (_name, scope, permissions) => {
    claims.scope = scope;
    signIn(...permissions);
    empty([BREEZE]);
    expect(description()).toBe('Sources: Breeze scans. No other source is connected.');
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('with a filter', () => {
  it('speaks of the filter and still names what is missing', () => {
    empty([BREEZE, source('sentinelone', { partial: true })], true);
    expect(title()).toBe('No threats match');
    expect(description()).toBe('Sources: Breeze scans, SentinelOne. Breeze gets only part of the threats of SentinelOne.');
  });

  it('does not send anybody to Integrations', () => {
    empty([BREEZE], true);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('offers to clear it where the list can', () => {
    const clear = vi.fn();
    render(<FindingsEmpty sources={[BREEZE]} filtered onClearFilters={clear} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

it('says that threats without a device are left out for a person of some sites', () => {
  notes([BREEZE], { siteLimited: true });
  expect(text('findings-notes')).toBe('Threats without a device are not shown to you, because you see only some sites.');
});

it('shows a source it does not know by the name it came with', () => {
  empty([BREEZE, source('newvendor')]);
  expect(description()).toBe('Sources: Breeze scans, newvendor.');
});
