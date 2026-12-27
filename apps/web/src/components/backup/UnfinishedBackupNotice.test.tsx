import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import UnfinishedBackupNotice, { type UnfinishedBackupFields } from './UnfinishedBackupNotice';

const text = (job: UnfinishedBackupFields) => {
  const { unmount } = render(<UnfinishedBackupNotice job={job} />);
  const found = screen.queryAllByTestId('unfinished-backup-notice').map((line) => line.textContent);
  unmount();
  return found;
};

describe('UnfinishedBackupNotice', () => {
  it('says that the run began again, why, and what helps', () => {
    expect(text({ startedOver: true })).toEqual([
      'The earlier unfinished backup is more than 4.5 days old and can no longer be continued. This backup starts from the beginning. '
      + 'What helps: a longer backup window or none, less data to back up, a faster connection, or fewer restarts.',
    ]);
  });

  it.each([
    [174, 76, '7 days', '3 days'],
    // The time left is never rounded up.
    [174, 71, '7 days', '2 days'],
    [90, 47, '4 days', '47 hours'],
    [41, 1, '41 hours', '1 hour'],
  ])('says that %i hours of work do not fit into %i', (needHours, leftHours, need, left) => {
    expect(text({ finishForecast: { needHours, leftHours } })).toEqual([
      `At the present speed this backup needs about ${need} more, but it must finish within ${left}.`,
    ]);
  });

  it('says nothing of any other job', () => {
    expect(text({})).toEqual([]);
    expect(text({ startedOver: false })).toEqual([]);
  });

  it('is a short label with the whole text on hover in a table', () => {
    render(<UnfinishedBackupNotice job={{ startedOver: true, finishForecast: { needHours: 174, leftHours: 76 } }} short />);
    const labels = screen.getAllByTestId('unfinished-backup-label');
    expect(labels.map((label) => label.textContent)).toEqual(['Started again from the beginning', 'Not enough time to finish']);
    expect(labels[1]!.title).toContain('needs about 7 days more');
  });
});
