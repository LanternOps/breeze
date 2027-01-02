// A count is a link only when the Devices list then shows the devices it counts (#14905).
import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GroupReviewCounts } from './GroupReviewCounts';

const execution = { source: 'admissions', memberCount: 6, admitted: 5, proposed: 3, removalProposed: 1 } as const;
const COUNTS = [['admitted', '4 admitted'], ['proposed', '3 proposed'], ['review', '4 to review']] as const;

describe('GroupReviewCounts', () => {
  it('links each count to its set', () => {
    render(<GroupReviewCounts groupId="g1" execution={execution} />);
    expect(screen.getAllByRole('link')).toHaveLength(3);
  });

  it('keeps every number as plain text where the list would show fewer devices', () => {
    render(<GroupReviewCounts groupId="g1" execution={execution} linked={false} />);
    expect(screen.queryByRole('link')).toBeNull();
    for (const [id, text] of COUNTS) {
      expect(screen.getByTestId(`group-${id}-count-g1`)).toHaveTextContent(text);
      expect(screen.getByTestId(`group-${id}-count-g1`)).not.toHaveAttribute('href');
    }
  });
});
