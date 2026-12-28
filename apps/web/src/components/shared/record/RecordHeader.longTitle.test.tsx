/** A title that is a hostname: `heading.clamp`. The heights are measured in a browser; here the classes stand for them. */
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import { RecordHeader } from './RecordHeader';
import type { RecordHeaderSpec } from './types';

const NAME = 'warehouse-front-desk-terminal-0123456789.long.example.test';
const draw = (heading?: RecordHeaderSpec<object>['heading']) =>
  render(
    <RecordHeader kind="device" id="d" record={{}} spec={{ title: NAME, heading, status: { label: 'Online', role: 'success' }, scope: { orgId: null }, actions: [] }} can={() => true} testId="rec" />,
  );
const title = () => screen.getByRole('heading', { level: 1 });
const row = () => title().parentElement!;

it('clamps to two lines on a phone and one beside the status, and keeps the whole name as its title', () => {
  draw({ clamp: true });
  expect(title()).toHaveAttribute('title', NAME);
  expect(title()).toHaveTextContent(NAME);
  expect(title()).toHaveClass('line-clamp-2', 'md:line-clamp-1', '[overflow-wrap:anywhere]');
});

it('puts the status under the title below md', () => {
  draw({ clamp: true });
  expect(row()).toContainElement(screen.getByTestId('rec-status'));
  expect(row()).toHaveClass('flex-col', 'max-md:items-start', 'md:flex-row');
});

it('is not on for a page that does not ask', () => {
  draw();
  expect(title()).not.toHaveAttribute('title');
  expect(title().className).toBe('min-w-0 break-words text-xl font-semibold tracking-tight focus:outline-none');
  expect(row().className).toBe('flex flex-wrap items-center gap-x-3 gap-y-1');
});

it('is smaller below sm for a page that asks for it, and for no other', () => {
  const { unmount } = draw({ clamp: true, compact: true });
  expect(title()).toHaveClass('text-xl', 'max-sm:text-base');
  unmount();
  draw({ clamp: true });
  expect(title()).not.toHaveClass('max-sm:text-base');
});
