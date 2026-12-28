import { fireEvent } from '@testing-library/react';
import { expect } from 'vitest';
import { installAstroClientRouterStandIn } from './astroClientRouterStandIn';

/**
 * Click a link as a user on the page it leads to, with Astro's router in place:
 * the page must hear a `hashchange` and end on the link's address.
 *
 * jsdom fires no `hashchange` in the same tick, so the helper waits for it.
 */
export async function expectSamePageClick(link: HTMLElement): Promise<void> {
  const target = new URL(link.getAttribute('href') ?? '', window.location.href);
  expect(target.hash, 'the link carries a fragment').not.toBe('');
  window.history.replaceState({}, '', `${target.pathname}${target.search}#before-the-click`);
  const heard: string[] = [];
  const listen = () => heard.push(window.location.hash);
  const router = installAstroClientRouterStandIn();
  window.addEventListener('hashchange', listen);
  try {
    fireEvent.click(link);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(router.intercepted, 'the router did not take the click').toHaveLength(0);
    expect(heard).toEqual([target.hash]);
  } finally {
    window.removeEventListener('hashchange', listen);
    router.uninstall();
  }
}
