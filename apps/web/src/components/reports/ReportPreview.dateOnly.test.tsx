import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ReportPreview from './ReportPreview';

const dataOf = (rows: Record<string, unknown>[]) => ({
  type: 'hardware_lifecycle' as const,
  format: 'pdf',
  generatedAt: '2026-12-03T15:30:00.000Z',
  data: { rows, rowCount: rows.length, summary: {} as Record<string, unknown> },
});

describe('ReportPreview raw table: date-only values and headers (#13284)', () => {
  it.each(['America/Chicago', 'Asia/Tokyo', 'UTC'])(
    'renders 2019-04-01 as that calendar date with no time, in %s',
    (timezone) => {
      render(<ReportPreview data={dataOf([{ purchaseDate: '2019-04-01' }])} timezone={timezone} />);
      const cell = document.querySelector('tbody td') as HTMLElement;
      // Exact calendar date in the formatting locale; a day/month swap or a shift fails.
      const expected = new Date(Date.UTC(2019, 3, 1)).toLocaleDateString(undefined, { timeZone: 'UTC' });
      expect(cell.textContent).toBe(expected);
      expect(cell.textContent).not.toMatch(/:/);
    }
  );

  it('keeps a real timestamp rendering with a time', () => {
    render(<ReportPreview data={dataOf([{ checkedAt: '2019-04-01T12:00:00.000Z' }])} timezone="UTC" />);
    expect((document.querySelector('tbody td') as HTMLElement).textContent).toMatch(/12:00/);
  });

  it('upper-cases acronyms in raw column headers', () => {
    render(<ReportPreview data={dataOf([{ id: 'y', osSupport: 'x', lifeUsed: 1 }])} timezone="UTC" />);
    const headers = Array.from(document.querySelectorAll('thead th')).map((th) => th.textContent);
    expect(headers).toEqual(['ID', 'OS Support', 'Life Used']);
  });

  it('names the buttons that turn the pages', () => {
    const rows = Array.from({ length: 60 }, (_, n) => ({ hostname: `pc-${n}` }));
    render(<ReportPreview data={dataOf(rows)} timezone="UTC" />);
    expect(screen.getByText('pc-0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.queryByText('pc-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(screen.getByText('pc-0')).toBeInTheDocument();
  });
});
