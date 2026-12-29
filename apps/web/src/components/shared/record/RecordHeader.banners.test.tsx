/** Stacked banners are spaced, and one that draws nothing takes no room. jsdom has no layout: the classes stand for it. */
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import { RecordHeader } from './RecordHeader';

const Nothing = () => null;
const draw = (banners: React.ReactNode[]) =>
  render(
    <RecordHeader kind="site" id="r" record={{}} spec={{ title: 'Depot', scope: { orgId: null }, actions: [], banners }} can={() => true} testId="rec" />,
  );

it('each banner is a box that the spacing applies to', () => {
  draw([<p>Archived</p>, <p>Isolated</p>]);
  const banners = screen.getByTestId('rec-banners');
  expect(banners.className).toContain('flex-col');
  expect(banners.className).toContain('gap-3');
  expect(banners.children).toHaveLength(2);
  for (const box of banners.children) expect(box.className).not.toContain('contents');
});

it('a banner that draws nothing leaves an empty box, which is not displayed', () => {
  draw([<Nothing />, <p>Isolated</p>, null]);
  const [first, second, third] = Array.from(screen.getByTestId('rec-banners').children);
  for (const box of [first, third]) {
    expect(box).toBeEmptyDOMElement();
    expect(box!.className).toContain('empty:hidden');
  }
  expect(second).toHaveTextContent('Isolated');
});

it('when none draws anything the whole block is not displayed', () => {
  draw([<Nothing />]);
  expect(screen.getByTestId('rec-banners').className).toContain('[&:not(:has(>:not(:empty)))]:hidden');
});
