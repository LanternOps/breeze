import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import AlertsSummary, { AlertsSummaryCompact } from './AlertsSummary';

const alerts = [{ severity: 'critical' as const, count: 1500, previousCount: 3200 }, { severity: 'low' as const, count: 1500, previousCount: 0 }];

/** The pieces of text that hold a number of four digits without a group. */
const ungrouped = (root: HTMLElement) =>
  [...root.querySelectorAll('*')].flatMap((el) => [...el.childNodes]).filter((node) => node.nodeType === Node.TEXT_NODE && /\d{4}/.test(node.textContent!)).map((node) => node.textContent);

describe('the numbers above the alerts', () => {
  it('have their groups: the total, each severity, the change and those of offline devices', () => {
    const { container } = render(<AlertsSummary alerts={alerts} staleCount={1234} />);
    for (const text of ['3,000', '1,700', '1,234 on offline devices', '3,200']) expect(container).toHaveTextContent(text);
    expect(screen.getAllByText('1,500')).toHaveLength(3); // both severities, and the rise of one of them
    expect(ungrouped(container)).toEqual([]);
  });

  it('in the small card too, also in what a button says', () => {
    const { container } = render(<AlertsSummaryCompact alerts={alerts} />);
    expect(container).toHaveTextContent('3,000');
    expect(ungrouped(container)).toEqual([]);
    expect(screen.getByTitle('1,500 critical alerts')).toBeInTheDocument();
  });
});
