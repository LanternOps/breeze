import { cloneElement, type ReactElement } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ChartWidget from './ChartWidget';

// The real drawing, in a box that says how wide it was asked to be.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children, width }: { children: ReactElement<{ width: number; height: number }>; width: number | string }) => (
    <div data-testid="chart" data-width={width}>{cloneElement(children, { width: 400, height: 200 })}</div>
  ),
}));

const DATA = [{ x: 'a', v: 1 }, { x: 'b', v: 2 }];
const width = () => screen.getByTestId('chart').dataset.width;

it.each(['line', 'bar', 'area'] as const)('a %s chart is as wide as the sheet while the browser prints', (type) => {
  render(<ChartWidget title="t" type={type} xKey="x" data={DATA} series={[{ key: 'v', label: 'V' }]} />);
  expect(width()).toBe('100%');
  fireEvent(window, new Event('beforeprint'));
  expect(width()).toBe('620');
  fireEvent(window, new Event('afterprint'));
  expect(width()).toBe('100%');
});

it('a round chart is no wider than it is high, so that it fits the card beside another', () => {
  render(<ChartWidget title="t" type="pie" nameKey="x" valueKey="v" data={DATA} height={180} />);
  expect(width()).toBe('100%');
  fireEvent(window, new Event('beforeprint'));
  expect(width()).toBe('180');
});

it('draws its line whole at once: paper does not wait for an animation', () => {
  const { container } = render(<ChartWidget title="t" type="line" xKey="x" data={DATA} series={[{ key: 'v', label: 'V' }]} />);
  expect(container.querySelector('path.recharts-line-curve')).not.toBeNull();
  expect(container.querySelector('path.recharts-line-curve')).not.toHaveAttribute('stroke-dasharray');
});
