import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { replaceUrl } from '../../lib/replaceUrl';
import { adoptStatusLink } from './patchDeviceList';
import { usePatchListLinks } from './usePatchListLinks';

const VIEW = 'patches.filters=x&patches.q=edge&patches.sort=title.desc';

/** Like the Compliance tab's list: rewrites a status link before anything reads it. */
function StatusLinks() {
  useLayoutEffect(() => {
    const adopt = () => {
      const next = adoptStatusLink(window.location.hash);
      if (next !== null) replaceUrl(`/patches${next}`);
    };
    window.addEventListener('hashchange', adopt, true);
    return () => window.removeEventListener('hashchange', adopt, true);
  }, []);
  return null;
}
function Page() {
  usePatchListLinks();
  return <StatusLinks />;
}

it('keeps the patches list over a status link, also when the Compliance tab was there first (after a reload)', async () => {
  window.history.replaceState({}, '', `/patches#${VIEW}`);
  const view = render(<Page />);
  await act(async () => {
    window.location.hash = '#compliance&status=failed';
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(window.location.hash).toContain(VIEW);
  expect(window.location.hash).toContain('devices.filters=');
  expect(window.location.hash).not.toContain('&status=');

  // Another page's hash is not this page's business.
  view.unmount();
  await act(async () => {
    window.location.hash = '#patches/p1&q=x';
    await new Promise((done) => setTimeout(done, 20));
  });
  expect(window.location.hash).toBe('#patches/p1&q=x');
});

const step = (go: () => void) => act(async () => { go(); await new Promise((done) => setTimeout(done, 40)); });

it.each(['', '#123456789', '#jobs', '#session&q=x'])('writes nothing into the address of another page while this one is still there (%s)', async (other) => {
  window.history.pushState({}, '', `/quick-support${other}`);
  window.history.pushState({}, '', `/patches#${VIEW}`);
  window.history.pushState({}, '', `/quick-support${other}`);
  window.history.go(-1);
  await vi.waitFor(() => expect(window.location.pathname).toBe('/patches'));
  render(<Page />);
  await step(() => window.history.back());
  expect(window.location.pathname + window.location.hash).toBe(`/quick-support${other}`);
  // The way back finds the list as it was left.
  await step(() => window.history.forward());
  expect(window.location.pathname + window.location.hash).toBe(`/patches#${VIEW}`);
  await step(() => window.history.forward());
  expect(window.location.pathname + window.location.hash).toBe(`/quick-support${other}`);
});
