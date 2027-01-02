import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import UnfinishedBackupNotice, { type UnfinishedBackupFields } from './UnfinishedBackupNotice';

const FACT = 'The earlier unfinished backup was more than 4.5 days old and could not be continued. This backup started again from the beginning.';
const ADVICE = 'What helps: start the next run sooner (a more frequent schedule or “Run backup now”), back up less data, '
  + 'use a faster connection, restart the device less often.';

const notices = (job: UnfinishedBackupFields, status = 'failed') => {
  const { unmount } = render(<UnfinishedBackupNotice job={{ status, ...job }} />);
  const found = screen.queryAllByTestId('unfinished-backup-notice').map((line) => ({ text: line.textContent, tone: line.dataset.tone }));
  unmount();
  return found;
};

describe('UnfinishedBackupNotice', () => {
  it.each(['pending', 'running', 'failed', 'cancelled'])('says of a %s run that it began again, why, and what helps', (status) => {
    expect(notices({ startedOver: true }, status)).toEqual([{ text: `${FACT} ${ADVICE}`, tone: 'warning' }]);
  });

  it.each(['completed', 'completed_with_errors', 'partial'])('only tells what happened once the run is %s', (status) => {
    expect(notices({ startedOver: true }, status)).toEqual([{ text: FACT, tone: 'neutral' }]);
  });

  it.each([
    [174, 76, '7 days', '3 days'],
    // The time left is never rounded up.
    [174, 71, '7 days', '2 days'],
    [90, 47, '4 days', '47 hours'],
    [41, 1, '41 hours', '1 hour'],
  ])('says that %i hours of work do not fit when the last run must start within %i', (needHours, leftHours, need, left) => {
    expect(notices({ finishForecast: { needHours, leftHours } })).toEqual([{
      text: `At the present speed this backup needs about ${need} more, but the last run that can continue it must start within ${left} and can take 24 hours at most.`,
      tone: 'warning',
    }]);
  });

  it('says nothing of any other job', () => {
    expect(notices({})).toEqual([]);
    expect(notices({ startedOver: false })).toEqual([]);
  });

  const both = { status: 'failed', startedOver: true, finishForecast: { needHours: 174, leftHours: 76 } };

  it('is a short label with the whole text on hover in the job list, where the details have it too', () => {
    render(<UnfinishedBackupNotice job={both} variant="label" />);
    const labels = screen.getAllByTestId('unfinished-backup-label');
    expect(labels.map((label) => label.textContent)).toEqual(['Started again from the beginning', 'Not enough time to finish']);
    expect(labels[1]!.title).toContain('needs about 7 days more');
    expect(labels[1]!.querySelector('.lucide-chevron-right')).toBeNull();
  });

  it('opens from the label where nothing else has the whole text', () => {
    render(<UnfinishedBackupNotice job={both} variant="disclosure" />);
    const label = screen.getAllByTestId('unfinished-backup-label')[0]!;
    // A summary takes the focus and answers to Enter, Space and touch.
    expect(label.tagName).toBe('SUMMARY');
    expect(label).toHaveTextContent('Started again from the beginning');
    expect(screen.getByText(`${FACT} ${ADVICE}`)).not.toBeVisible();
    fireEvent.click(label);
    expect(screen.getByText(`${FACT} ${ADVICE}`)).toBeVisible();
  });

  it('shows on the label that it opens, and adds nothing to its name', () => {
    render(<UnfinishedBackupNotice job={{ status: 'failed', startedOver: true }} variant="disclosure" />);
    const label = screen.getByTestId('unfinished-backup-label');
    const chevron = label.querySelector('.lucide-chevron-right');
    // The chevron follows the open state of the details around it.
    expect(chevron).toHaveClass('group-open:rotate-90');
    expect(chevron!.closest('details')).toHaveClass('group');
    expect(chevron).toHaveAttribute('aria-hidden', 'true');
    expect(label.textContent).toBe('Started again from the beginning');
  });
});
