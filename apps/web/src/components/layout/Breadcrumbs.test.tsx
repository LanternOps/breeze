import '../../lib/i18n';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import Breadcrumbs from './Breadcrumbs';

// #7178: on mobile (390px) a long breadcrumb row neither wraps nor scrolls —
// the middle crumb wraps onto two lines and the last crumb gets clipped mid-word
// before its own `truncate` can apply. jsdom has no layout engine, so these
// assertions target the markup/classes that carry the fix (min-w-0 so flex
// items can shrink below content size, truncate on every crumb) rather than
// pixel measurements.
describe('Breadcrumbs (#7178 mobile overflow)', () => {
  const items = [
    { label: 'Settings', href: '/settings' },
    { label: 'Organizations', href: '/settings/organizations' },
    { label: 'Default Organization', href: '/settings/organizations/org-1' },
    { label: 'Default Site' },
  ];

  it('gives every crumb (not just the last) min-w-0 so it can shrink instead of wrapping', () => {
    render(<Breadcrumbs items={items} />);
    const listItems = screen.getAllByRole('listitem');
    expect(listItems.length).toBe(items.length);
    for (const li of listItems) {
      expect(li.className).toMatch(/\bmin-w-0\b/);
    }
  });

  it('truncates every crumb label, not only the last one', () => {
    render(<Breadcrumbs items={items} />);
    const middleLink = screen.getByRole('link', { name: 'Default Organization' });
    expect(middleLink.className).toMatch(/\btruncate\b/);

    const lastCrumb = screen.getByText('Default Site');
    expect(lastCrumb.className).toMatch(/\btruncate\b/);
  });

  it('the list itself allows shrinking below its content width (min-w-0) so it can be constrained by an ancestor', () => {
    render(<Breadcrumbs items={items} />);
    const list = screen.getByRole('list');
    expect(list.className).toMatch(/\bmin-w-0\b/);
  });

  it('truncates a middle crumb with no href too (the plain-span branch, not just the linked-anchor branch)', () => {
    const itemsWithUnlinkedMiddle = [
      { label: 'Settings', href: '/settings' },
      { label: 'Organizations' }, // no href, but not the last item
      { label: 'Default Site' },
    ];
    render(<Breadcrumbs items={itemsWithUnlinkedMiddle} />);
    const middleCrumb = screen.getByText('Organizations');
    expect(middleCrumb.tagName).toBe('SPAN');
    expect(middleCrumb.className).toMatch(/\btruncate\b/);
  });
});

// Sweep: at 390px the current-page crumb was squeezed hardest (72px). It must
// not shrink; middle/ancestor crumbs shrink (and truncate) first.
describe('Breadcrumbs shrink priority', () => {
  const items = [
    { label: 'Settings', href: '/settings' },
    { label: 'Organizations', href: '/settings/organizations' },
    { label: 'Default Organization', href: '/settings/organizations/org-1' },
    { label: 'Default Site' },
  ];

  it('never shrinks the last crumb but lets earlier crumbs shrink', () => {
    render(<Breadcrumbs items={items} />);
    const listItems = screen.getAllByRole('listitem');
    const last = listItems[listItems.length - 1];
    expect(last.className).toMatch(/\bshrink-0\b/);
    for (const li of listItems.slice(0, -1)) {
      expect(li.className).not.toMatch(/\bshrink-0\b/);
    }
  });
});


// A crumb with `onClick` handles a plain click itself (e.g. a router
// soft-navigation) but stays a real link for modifier/middle clicks.
describe('Breadcrumbs onClick', () => {
  it('runs onClick and suppresses navigation on a plain left click', () => {
    const onClick = vi.fn();
    render(<Breadcrumbs items={[{ label: 'Devices', href: '/devices', onClick }, { label: 'Edge 01' }]} />);
    const link = screen.getByRole('link', { name: 'Devices' });
    expect(link).toHaveAttribute('href', '/devices');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(event);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves a cmd/ctrl-click to the browser so the href opens in a new tab', () => {
    const onClick = vi.fn();
    render(<Breadcrumbs items={[{ label: 'Devices', href: '/devices', onClick }, { label: 'Edge 01' }]} />);
    const link = screen.getByRole('link', { name: 'Devices' });
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true });
    link.dispatchEvent(event);
    expect(onClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('Breadcrumbs: a last part that is cut', () => {
  const NAME = 'Reset the network adapter when the link drops';
  const show = (title?: string) => {
    render(<Breadcrumbs items={[{ label: 'Scripts', href: '/scripts' }, { label: NAME, title }]} />);
    const last = screen.getByText(NAME);
    // jsdom has no layout: what the browser would measure.
    Object.defineProperty(last, 'scrollWidth', { configurable: true, value: 320 });
    Object.defineProperty(last, 'clientWidth', { configurable: true, value: 200 });
    return last;
  };

  it('can be read in full under the pointer, and only while it is cut', () => {
    const last = show();
    expect(last).not.toHaveAttribute('title');
    fireEvent.pointerEnter(last);
    expect(last).toHaveAttribute('title', NAME);
    Object.defineProperty(last, 'clientWidth', { configurable: true, value: 320 });
    fireEvent.pointerEnter(last);
    expect(last).not.toHaveAttribute('title');
  });

  it('keeps a title that the page gives', () => {
    const last = show('web-01.example.com');
    fireEvent.pointerEnter(last);
    expect(last).toHaveAttribute('title', 'web-01.example.com');
  });
});
