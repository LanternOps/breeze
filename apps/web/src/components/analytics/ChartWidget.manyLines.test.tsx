import '@/lib/i18n';
import { cloneElement, type ReactElement } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import ChartWidget, { type ChartType } from './ChartWidget';

vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) => cloneElement(children, { width: 400, height: 200 }),
}));

/** Port n runs at n × 10 on average; port 3 has a gap. */
const series = (count: number) => Array.from({ length: count }, (_, i) => ({ key: `p${i + 1}`, label: `Port ${i + 1}` }));
const data = (count: number) => [5, 15].map((factor, row) => ({
  x: row === 0 ? 'a' : 'b',
  ...Object.fromEntries(series(count).map(({ key }, i) => [key, key === 'p3' && row === 1 ? null : (i + 1) * factor])),
}));
const draw = (count: number, type: ChartType = 'line') =>
  render(<ChartWidget title="Traffic" type={type} xKey="x" data={data(count)} series={series(count)} />).container;
const MARK = { line: 'path.recharts-line-curve', area: 'path.recharts-area-curve', bar: '.recharts-bar' } as const;
const looks = (box: HTMLElement, type: keyof typeof MARK = 'line') => [...box.querySelectorAll(MARK[type])].map((mark) => {
  const el = type === 'bar' ? mark.querySelector('path')! : mark;
  return [el.getAttribute('stroke'), el.getAttribute('fill'), el.getAttribute('stroke-dasharray')].join('|');
});
const names = () => screen.getAllByRole('checkbox').map((box) => box.closest('label')!.textContent);
const on = () => screen.getAllByRole('checkbox', { checked: true }).map((box) => box.closest('label')!.textContent);

describe('a chart with more than six lines', () => {
  it('draws the six busiest at first, and lists all with their average, the busiest first', () => {
    const box = draw(30);
    expect(looks(box)).toHaveLength(6);
    expect(names()).toHaveLength(30);
    expect(names().slice(0, 2)).toEqual(['Port 30 300', 'Port 29 290']);
    expect(on()).toEqual(['Port 30 300', 'Port 29 290', 'Port 28 280', 'Port 27 270', 'Port 26 260', 'Port 25 250']);
    // A gap is no zero: the average is of what was measured.
    expect(names()).toContain('Port 3 15');
    expect(screen.getByRole('status')).toHaveTextContent('6 of 30 shown');
  });

  it('switches a line on and off with the keyboard, and the others keep their look', async () => {
    const user = userEvent.setup();
    const box = draw(30);
    const before = looks(box);
    const port1 = screen.getByRole('checkbox', { name: /^Port 1 / });
    port1.focus();
    await user.keyboard(' ');
    expect(port1).toBeChecked();
    expect(port1).toHaveFocus();
    expect(looks(box)).toHaveLength(7);
    expect(looks(box)).toEqual(expect.arrayContaining(before));
    expect(screen.getByRole('status')).toHaveTextContent('7 of 30 shown');
    await user.click(screen.getByRole('checkbox', { name: /^Port 29 / }));
    await user.click(port1);
    expect(looks(box)).toHaveLength(5);
  });

  it.each(['line', 'area', 'bar'] as const)('gives no two that are on the same look (%s)', async (type) => {
    const box = draw(30, type);
    const user = userEvent.setup({ delay: null });
    // Off and on again in between, so that a freed look is taken by another.
    await user.click(screen.getByRole('checkbox', { name: /^Port 30 / }));
    for (const port of screen.getAllByRole('checkbox', { checked: false })) await user.click(port);
    expect(looks(box, type)).toHaveLength(30);
    expect(new Set(looks(box, type)).size).toBe(30);
  }, 20_000);

  it('keeps the choice when newer values arrive', async () => {
    const user = userEvent.setup();
    const { rerender, container } = render(<ChartWidget title="Traffic" type="line" xKey="x" data={data(8)} series={series(8)} />);
    await user.click(screen.getByRole('checkbox', { name: /^Port 8 / }));
    rerender(<ChartWidget title="Traffic" type="line" xKey="x" data={[...data(8), { x: 'c', p1: 9000 }]} series={series(8)} />);
    expect(looks(container)).toHaveLength(5);
    expect(screen.getByRole('checkbox', { name: /^Port 1 / })).not.toBeChecked();
  });

  it('draws the busiest again when none of the chosen lines is among the new ones, but not when all were switched off', async () => {
    const user = userEvent.setup();
    const other = series(8).map(({ key, label }) => ({ key: `q${key}`, label: `Other ${label}` }));
    const values = ['a', 'b'].map((x) => ({ x, ...Object.fromEntries(other.map(({ key }, i) => [key, i + 1])) }));
    const { rerender, container } = render(<ChartWidget title="Traffic" type="line" xKey="x" data={data(8)} series={series(8)} />);
    await user.click(screen.getByRole('checkbox', { name: /^Port 8 / }));
    rerender(<ChartWidget title="Traffic" type="line" xKey="x" data={values} series={other} />);
    expect(looks(container)).toHaveLength(6);
    for (const box of screen.getAllByRole('checkbox', { checked: true })) await user.click(box);
    expect(looks(container)).toHaveLength(0);
    expect(screen.getByRole('status')).toHaveTextContent('0 of 8 shown');
  });
});

it('a chart with six lines is as it was: all drawn, six colours, and no switches', () => {
  const box = draw(6);
  expect(looks(box)).toHaveLength(6);
  expect(new Set(looks(box)).size).toBe(6);
  expect(box.querySelector('[stroke-dasharray]:is(path.recharts-line-curve)')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('Port 1')).toBeInTheDocument();
});
