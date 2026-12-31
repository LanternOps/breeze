import { act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { vi } from 'vitest';

/** A `window.matchMedia` that answers `min-width` / `max-width` queries for one window width. */
export function matchMediaAt(width: number): typeof window.matchMedia {
  return ((query: string) => {
    const min = /min-width:\s*([\d.]+)px/.exec(query);
    const max = /max-width:\s*([\d.]+)px/.exec(query);
    return {
      matches: Boolean(min || max) && (!min || width >= Number(min[1])) && (!max || width <= Number(max[1])),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }) as unknown as typeof window.matchMedia;
}

/**
 * What a page load does to an island: the server draws it without
 * `matchMedia`, the browser gets that HTML and hydrates it at `width`.
 * `render()` cannot stand in for this: it starts from an empty container, so an
 * attribute React leaves as the server wrote it never shows.
 *
 * `inBrowser` sets up what else only the browser has (stored preferences).
 *
 * Leaves `window.matchMedia` at `width`; the caller restores it.
 */
export async function hydrateFromServer(ui: ReactElement, width: number, inBrowser?: () => void) {
  // @ts-expect-error the server has no matchMedia
  window.matchMedia = undefined;
  const serverHtml = renderToString(ui);
  window.matchMedia = matchMediaAt(width);
  inBrowser?.();

  const container = document.createElement('div');
  container.innerHTML = serverHtml;
  document.body.appendChild(container);
  const onRecoverableError = vi.fn();
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  let root!: Root;
  await act(async () => {
    root = hydrateRoot(container, ui, { onRecoverableError });
  });
  // React reports an attribute it left alone on the console only.
  const mismatches = consoleError.mock.calls.filter(([message]) => /hydrat|did not match|didn't match/i.test(String(message)));
  consoleError.mockRestore();
  return {
    container,
    serverHtml,
    mismatches,
    onRecoverableError,
    unmount: () => { act(() => root.unmount()); container.remove(); },
  };
}
