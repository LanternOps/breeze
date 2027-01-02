import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import VerificationHistoryList from './VerificationHistoryList';

it('shows the start in the zone that the page gives (SB20)', () => {
  render(
    <VerificationHistoryList
      limit={50}
      timezone="America/Denver"
      verifications={[{
        id: 'v-1', deviceId: 'd-1', verificationType: 'integrity', status: 'passed',
        startedAt: '2027-01-01T20:27:32.000Z', filesVerified: 1, filesFailed: 0,
      }]}
    />,
  );
  expect(screen.getAllByText('Jan 1, 2027, 01:27 PM MST').length).toBeGreaterThan(0);
});
