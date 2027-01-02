import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { RecordFacts } from './RecordFacts';

describe('RecordFacts', () => {
  it('one dl; a missing value uses MissingValue', () => {
    const { container } = render(
      <RecordFacts
        facts={[
          { id: 'tz', label: 'Timezone', value: 'UTC', testId: 'tz' },
          { id: 'zero', label: 'Open alerts', value: 0, testId: 'zero' },
          { id: 'null', label: 'Address', value: null, testId: 'null' },
          { id: 'empty', label: 'Agent', value: '', missing: 'notApplicable', testId: 'empty' },
        ]}
      />,
    );
    expect(container.querySelectorAll('dl')).toHaveLength(1);
    expect([...container.querySelectorAll('dt')].map((el) => el.textContent)).toEqual(['Timezone', 'Open alerts', 'Address', 'Agent']);
    expect(screen.getByTestId('tz')).toHaveTextContent('UTC');
    expect(screen.getByTestId('zero')).toHaveTextContent('0');
    expect(screen.getByTestId('null')).toHaveTextContent('Not reported');
    expect(screen.getByTestId('empty')).toHaveTextContent('Not applicable');
  });
});
