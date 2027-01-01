import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import SkipLink from './SkipLink';

const frame = (
  <>
    <SkipLink />
    <nav><a href="/devices">Devices</a></nav>
    <main id="main-content" tabIndex={-1}><button type="button">Add device</button></main>
  </>
);

it('is the first control, and takes the keyboard past the menu without touching the address', async () => {
  window.history.replaceState(null, '', '/devices#q=pc');
  const user = userEvent.setup();
  render(frame);
  await user.tab();
  expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('main')).toHaveFocus();
  // The hash holds filters and tabs.
  expect(window.location.hash).toBe('#q=pc');
  await user.tab();
  expect(screen.getByRole('button', { name: 'Add device' })).toHaveFocus();
});

it('is hidden until it has the focus', () => {
  render(frame);
  const classes = screen.getByRole('link', { name: 'Skip to content' }).className.split(' ');
  expect(classes).toEqual(expect.arrayContaining(['sr-only', 'focus:not-sr-only', 'focus:fixed']));
});
