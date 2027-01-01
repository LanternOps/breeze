import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { ScheduleButton } from './ScheduleButton';
import type { ScheduleBlock } from './scheduleRules';

const draw = (props: Partial<Parameters<typeof ScheduleButton>[0]> = {}) => {
  const onPress = vi.fn();
  render(<ScheduleButton onPress={onPress} block={null} testId="go" {...props} />);
  return { onPress, button: screen.getByTestId('go') };
};

describe('ScheduleButton', () => {
  it('is pressed, and has no reason to give', () => {
    const { button, onPress } = draw();
    expect(button).toHaveAccessibleName('Schedule…');
    expect(button).not.toHaveAttribute('aria-describedby');
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('names the script where a page has a button for each', () => {
    expect(draw({ scriptName: 'Clean' }).button).toHaveAccessibleName('Schedule Clean…');
  });

  it.each<[ScheduleBlock, string]>([
    ['no_permission', 'Scheduling needs the permission to change automations.'],
    ['several_owners', 'A schedule belongs to one organization. Choose devices of one organization, or a partner-wide device group.'],
    ['partner_forbidden', 'Only people who manage partner-wide items can schedule on this group.'],
    ['partner_script', 'A partner-wide schedule takes only partner-wide and built-in scripts.'],
    ['script_other_owner', 'This script belongs to another organization than the chosen devices or groups.'],
    ['devices_unavailable', 'Some devices belong to another organization or are no longer available. Choose the devices again.'],
    ['elevated', 'A schedule cannot run a script elevated. Choose another identity.'],
    ['identity', "You can no longer choose the identity. Take the script's own."],
  ])('a disabled button is described by its reason, in sight: %s', (block, text) => {
    const { button, onPress } = draw({ block });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(text);
    expect(screen.getByText(text)).toBeVisible();
    fireEvent.click(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('keeps its place in the Tab order while it reads, says so, and takes no press', () => {
    const { button, onPress } = draw({ busy: true, message: 'Reading the organization of the devices…' });
    expect(button).not.toHaveAttribute('disabled');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Reading the organization of the devices…');
    fireEvent.click(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('says why the last press did not leave the page, and can be pressed again', () => {
    const { button, onPress } = draw({ message: 'Try again.' });
    expect(screen.getByRole('status')).toHaveTextContent('Try again.');
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('leaves the words to a text of the page that it is given', () => {
    render(<p id="shared">One reason for all</p>);
    const { button } = draw({ block: 'no_permission', describedBy: 'shared' });
    expect(button).toHaveAccessibleDescription('One reason for all');
    expect(screen.queryByText(/needs the permission/)).toBeNull();
  });
});
