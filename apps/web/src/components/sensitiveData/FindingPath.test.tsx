import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import FindingPath, { shortFindingPath } from './FindingPath';

describe('the path of a finding', () => {
  it('is cut in the middle and keeps the drive and the whole file name', () => {
    const path = 'C:\\Users\\Public\\Documents\\Accounting\\Year 2026\\Exports\\card-numbers-export-final-version-0001.csv';
    const short = shortFindingPath(path);
    expect(short.length).toBeLessThan(path.length);
    expect(short).toMatch(/^C:\\Users\\Publi…/);
    expect(short.endsWith('\\card-numbers-export-final-version-0001.csv')).toBe(true);
    expect(shortFindingPath('/srv/share/finance/archive/customers/2026/a.csv')).toBe('/srv/share/fin…e/archive/customers/2026/a.csv');
  });

  it('stays whole when cutting would save nothing', () => {
    expect(shortFindingPath('/home/cards.csv')).toBe('/home/cards.csv');
    const name = `/srv/data/a/b/${'x'.repeat(60)}.csv`;
    expect(shortFindingPath(name)).toBe(name);
  });

  it('is whole on hover and for a screen reader, and shows once when it is short', () => {
    const path = '/srv/share/finance/archive/customers/2026/exports/cards.csv';
    const { container, rerender } = render(<FindingPath path={path} />);
    expect(container.firstElementChild).toHaveAttribute('title', path);
    expect(screen.getByText(path)).not.toHaveAttribute('aria-hidden');
    expect(screen.getByText(shortFindingPath(path))).toHaveAttribute('aria-hidden', 'true');
    // A copied row holds the real path only.
    expect(screen.getByText(shortFindingPath(path))).toHaveClass('select-none');
    rerender(<FindingPath path="/a.txt" />);
    expect(screen.getAllByText('/a.txt')).toHaveLength(1);
  });
});
