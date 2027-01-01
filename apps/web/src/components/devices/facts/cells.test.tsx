import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import '../../../lib/i18n';
import { CountValue, NotReported, Pill, Unknown } from './cells';

it('three answers read as three', () => {
  render(
    <>
      <NotReported testId="none" />
      <Unknown testId="unknown" />
      <CountValue value={null} testId="missing" />
      <CountValue value={0} testId="zero" warnAbove={0} />
      <CountValue value={2} testId="two" warnAbove={0} />
      <Pill tone="green" testId="pill">On</Pill>
    </>,
  );
  const text = (id: string) => screen.getByTestId(id).textContent;
  expect([text('none'), text('unknown'), text('missing'), text('zero'), text('two'), text('pill')]).toEqual(['Not reported', 'Unknown', 'Unknown', '0', '2', 'On']);
  expect(screen.getByTestId('zero')).not.toHaveClass('text-warning-ink');
  expect(screen.getByTestId('two')).toHaveClass('text-warning-ink');
});
