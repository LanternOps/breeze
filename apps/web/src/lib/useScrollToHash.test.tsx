import { act, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { scrollMock } = vi.hoisted(() => ({ scrollMock: vi.fn() }));
vi.mock('./scrollWithin', () => ({ scrollWithinNearest: scrollMock }));

import { useScrollToHash } from './useScrollToHash';

const ANCHORS = ['one', 'two'] as const;

function Page({ ready }: { ready: boolean }) {
  useScrollToHash(ANCHORS, ready);
  return ready ? <><div id="one" /><div id="two" /><div id="other" /></> : <p>Loading</p>;
}

const setHash = (hash: string) => window.history.replaceState(null, '', `/page${hash}`);
const scrolledTo = () => scrollMock.mock.calls.map(([el]) => (el as HTMLElement).id);

beforeEach(() => { scrollMock.mockReset(); setHash(''); });
afterEach(() => setHash(''));

describe('useScrollToHash', () => {
  it('waits for the content, then scrolls to the start of the section in the hash', () => {
    setHash('#two');
    const view = render(<Page ready={false} />);
    expect(scrollMock).not.toHaveBeenCalled();
    view.rerender(<Page ready />);
    expect(scrolledTo()).toEqual(['two']);
    expect(scrollMock.mock.calls[0][1]).toEqual({ block: 'start' });
  });

  it('does not scroll again when the page renders again', () => {
    setHash('#two');
    const view = render(<Page ready />);
    view.rerender(<Page ready />);
    expect(scrolledTo()).toEqual(['two']);
  });

  it('follows a hash change while the page is open, and stops after unmount', () => {
    const view = render(<Page ready />);
    expect(scrollMock).not.toHaveBeenCalled();
    setHash('#one');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(scrolledTo()).toEqual(['one']);
    view.unmount();
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(scrolledTo()).toEqual(['one']);
  });

  it.each(['', '#other', '#ssoReauthGrant=one', '#%E0%A4%A'])('leaves the hash %j alone', (hash) => {
    setHash(hash);
    render(<StrictMode><Page ready /></StrictMode>);
    expect(scrollMock).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(hash);
  });
});
