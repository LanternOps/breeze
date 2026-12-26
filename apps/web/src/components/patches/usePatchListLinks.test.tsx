import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { expect, it } from 'vitest';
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
