import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `/security/edr` navigates on its own, so it must start no token refresh
// (#9476). These factories throw: any import of a store fails this whole file.
vi.mock('../../stores/auth', () => {
  throw new Error('EdrRedirect must not load stores/auth');
});
vi.mock('../../stores/featuresStore', () => {
  throw new Error('EdrRedirect must not load stores/featuresStore');
});

import EdrRedirect from './EdrRedirect';
import { ALL_STATES, filterOf } from './threats/findingFilters';
import { findingsHref } from './threats/findingLinks';

const replace = vi.fn();
const original = window.location;
const openAt = (hash: string) =>
  Object.defineProperty(window, 'location', { configurable: true, value: { pathname: '/security/edr', search: '', hash, replace } });

beforeEach(() => {
  replace.mockReset();
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', { configurable: true, value: original });
});

const OTHER_SOURCES = ['sentinelone', 'huntress', 'bitdefender', 'emsisoft'];
const NEWEST = { sort: 'detectedAt.desc' };

describe('an old address of the EDR page', () => {
  it.each([
    ['', 'the open threats of every product but Breeze', findingsHref(filterOf({ source: OTHER_SOURCES }))],
    ['#sentinelone', 'all of SentinelOne, newest first', findingsHref(filterOf({ source: ['sentinelone'], state: ALL_STATES, disconnected: true }), NEWEST)],
    ['#huntress', 'all of Huntress, newest first', findingsHref(filterOf({ source: ['huntress'], state: ALL_STATES, disconnected: true }), NEWEST)],
    ['#other-edr', 'the open ones of the other products, newest first', findingsHref(filterOf({ source: ['bitdefender', 'emsisoft'] }), NEWEST)],
    ['#main-content', 'a hash of no tab: as without one', findingsHref(filterOf({ source: OTHER_SOURCES }))],
    ['#huntress&q=emo&page=2&size=25&open=1', 'what it said, with the finding open', `${findingsHref(filterOf({ source: ['huntress'], state: ALL_STATES, disconnected: true }))}&findings.q=emo&findings.sort=detectedAt.desc&findings.page=2&findings.size=25&open=huntress%3A1`],
  ])('%s moves on once, to %s', (hash, _what, href) => {
    openAt(hash);
    const { container, rerender } = render(<EdrRedirect />);
    rerender(<EdrRedirect />);
    // `replace`, so that Back leaves the old address behind.
    expect(replace.mock.calls).toEqual([[href]]);
    expect(container).toBeEmptyDOMElement();
    expect(fetch).not.toHaveBeenCalled();
  });
});
