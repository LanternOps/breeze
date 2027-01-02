import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import OutcomeNotice, { heldBy } from '../components/shared/OutcomeNotice';
import { ReadRefusedError } from '../lib/outcomeCheck';
import { runLogoutHooks } from '../stores/logoutHooks';
import { useOutcomeCheck, type LookForIt } from './useOutcomeCheck';

vi.mock('../lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));

const look = vi.fn<LookForIt>();
const found = vi.fn();
const send = vi.fn();
const closed = vi.fn();
let late: (() => void) | undefined;

function Form({ with: second }: { with?: LookForIt }) {
  const lost = useOutcomeCheck();
  late = () => lost.begin(look, closed);
  return (
    <>
      {lost.state && <OutcomeNotice id="n" state={lost.state} message="No answer came back." onRetry={lost.lookAgain} returnFocus={() => {}} testId="n" />}
      <button type="button" onClick={() => lost.begin(look, closed)}>Lose</button>
      <button type="button" onClick={() => second && lost.begin(second, closed)}>Lose another</button>
      <button type="button" {...heldBy(lost, 'n')} onClick={() => void lost.press(send)}>Save</button>
      <button type="button" onClick={() => lost.clear()}>Close</button>
    </>
  );
}
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); });
const press = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await settle(); };
const save = () => screen.getByRole('button', { name: 'Save' });

beforeEach(() => { vi.resetAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

it('looks twice, says that it is not in the list yet, and the next press looks once more before it sends', async () => {
  look.mockResolvedValue(null);
  render(<Form />);
  await press('Lose');
  expect(look).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('n')).toHaveTextContent(/not in the list yet/);
  expect(save()).not.toHaveAttribute('aria-disabled');
  await press('Save');
  expect(look).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('n')).toBeNull();
});

it('holds the button with the reason while it is not known, and sends nothing later by itself', async () => {
  look.mockResolvedValue(null);
  render(<Form />);
  await press('Lose');
  look.mockRejectedValue(new Error('offline'));
  await press('Save');
  await press('Save');
  expect(save()).toHaveAttribute('aria-disabled', 'true');
  expect(save()).toHaveAccessibleDescription(/No answer came back/);
  look.mockResolvedValue(null);
  await press('Retry');
  expect(screen.getByTestId('n')).toHaveTextContent(/not in the list yet/);
  expect(send).not.toHaveBeenCalled();
});

it('a list that may not be read ends the check: the notice stays, and the button works', async () => {
  look.mockRejectedValue(new ReadRefusedError('403'));
  render(<Form />);
  await press('Lose');
  expect(look).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('n')).toHaveTextContent('No answer came back.');
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  await press('Save');
  expect(look).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it('finds the first of two lost answers', async () => {
  look.mockResolvedValue(null);
  const second = vi.fn<LookForIt>().mockResolvedValue(null);
  render(<Form with={second} />);
  await press('Lose');
  await press('Save');
  look.mockResolvedValue(found);
  await press('Lose another');
  expect(found).toHaveBeenCalledTimes(1);
});

it('says once that it was closed before it was known', async () => {
  look.mockRejectedValue(new Error('offline'));
  const { unmount } = render(<Form />);
  await press('Lose');
  await press('Close');
  await press('Close');
  unmount();
  expect(closed).toHaveBeenCalledTimes(1);
  act(() => late!()); // the answer was lost only now
  expect(closed).toHaveBeenCalledTimes(2);
});

it('after a sign-out nothing is read or said: it is not for the next person', async () => {
  look.mockRejectedValue(new Error('offline'));
  const { unmount } = render(<Form />);
  await press('Lose');
  runLogoutHooks();
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(look).toHaveBeenCalledTimes(1);
  unmount();
  act(() => late!());
  expect(closed).not.toHaveBeenCalled();
});
