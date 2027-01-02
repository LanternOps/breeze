import { act } from '@testing-library/react';

/**
 * For a list whose drawer has an entry of its own: a phone, and a history whose
 * steps can be counted. jsdom takes each of them as a task, and an `act` holds
 * back what React does between two of them.
 */
const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
export async function historySettled(): Promise<void> {
  react.IS_REACT_ACT_ENVIRONMENT = false;
  await new Promise((done) => setTimeout(done, 80));
  react.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => {});
}

/** The window is that of a phone until the returned function is called. */
export function onPhone(): () => void {
  const before = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  return () => { window.matchMedia = before; };
}

/** The page before the list, with the hash of the list, so that the page under test does not show another tab there; and the list. */
export function arriveAt(url: string): void {
  history.pushState({ index: 0 }, '', `/before${new URL(url, location.href).hash}`);
  history.pushState({ index: 1 }, '', url);
}
