import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '../../../lib/i18n';
import { MissingValue, type MissingValueReason } from './MissingValue';

const draw = (props: { reason: MissingValueReason; filterable?: boolean; hint?: string }) =>
  render(<MissingValue {...props} />).container;

/** What a sighted user reads: the text outside the screen-reader-only part. */
const visible = (el: HTMLElement) => {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.sr-only').forEach((n) => n.remove());
  return copy.textContent;
};

/** What a screen reader reads: the text outside the aria-hidden part. */
const spoken = (el: HTMLElement) => {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
  return copy.textContent;
};

describe('MissingValue', () => {
  it('draws one em dash with "Not reported" for screen readers', () => {
    const el = draw({ reason: 'notReported' });
    expect(visible(el)).toBe('\u2014');
    expect(spoken(el)).toBe('Not reported');
  });

  it('draws the same dash with "Not applicable", also in a filterable column', () => {
    for (const filterable of [false, true]) {
      const el = draw({ reason: 'notApplicable', filterable });
      expect(visible(el)).toBe('\u2014');
      expect(spoken(el)).toBe('Not applicable');
    }
  });

  it('writes the words in a filterable column', () => {
    const el = draw({ reason: 'notReported', filterable: true });
    expect(visible(el)).toBe('Not reported');
    expect(spoken(el)).toBe('Not reported');
  });

  it('writes Unknown and None as words', () => {
    for (const [reason, word] of [['unknown', 'Unknown'], ['none', 'None']] as const) {
      const el = draw({ reason });
      expect(visible(el)).toBe(word);
      expect(spoken(el)).toBe(word);
    }
  });

  it('gives the hint as a tooltip and to screen readers', () => {
    const el = draw({ reason: 'notReported', hint: 'Needs an agent update' });
    expect(screen.getByTitle('Needs an agent update')).toBeInTheDocument();
    expect(visible(el)).toBe('\u2014');
    expect(spoken(el)).toBe('Not reported (Needs an agent update)');
  });

  it('speaks a visible word once when it carries a hint', () => {
    const el = draw({ reason: 'none', hint: 'No alert is open' });
    expect(visible(el)).toBe('None');
    expect(spoken(el)).toBe('None (No alert is open)');
  });
});
