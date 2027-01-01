import { useEffect, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import IdleWarningDialog from './IdleWarningDialog';

const submitted = vi.fn();

/** As AdminSessionManager does it: any key or press anywhere answers the warning. */
function Page() {
  const [warning, setWarning] = useState(false);
  useEffect(() => {
    const open = () => setWarning(true);
    const answer = () => setWarning(false);
    window.addEventListener('warn', open);
    window.addEventListener('keydown', answer);
    window.addEventListener('mousedown', answer);
    window.addEventListener('other-tab', answer);
    return () => {
      window.removeEventListener('warn', open);
      window.removeEventListener('keydown', answer);
      window.removeEventListener('mousedown', answer);
      window.removeEventListener('other-tab', answer);
    };
  }, []);
  return (
    <form onSubmit={(event) => { event.preventDefault(); submitted(); }}>
      <input aria-label="Name" />
      <input aria-label="Notes" />
      <button type="submit">Save</button>
      {warning && <IdleWarningDialog remainingMs={60_000} signingOut={false} onStay={() => setWarning(false)} />}
    </form>
  );
}
const signal = (name: string) => act(async () => { window.dispatchEvent(new Event(name)); });
const notes = () => screen.getByLabelText('Notes');

describe('IdleWarningDialog gives the focus back', () => {
  beforeEach(() => submitted.mockClear());

  const open = async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(notes());
    await user.keyboard('half a sen');
    await signal('warn');
    expect(screen.getByTestId('idle-warning-stay')).toHaveFocus();
    return user;
  };

  it.each(['{Enter}', ' ', 'x', '{Tab}'])('after the key "%s", which does nothing in the field', async (key) => {
    const user = await open();
    await user.keyboard(key);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(notes()).toHaveFocus();
    expect(notes()).toHaveValue('half a sen');
    expect(submitted).not.toHaveBeenCalled();
    await user.keyboard('tence');
    expect(notes()).toHaveValue('half a sentence');
  });

  it('not before the key is up: the key would act in the field', async () => {
    await open();
    fireEvent.keyDown(screen.getByTestId('idle-warning-stay'), { key: 'Enter' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(notes()).not.toHaveFocus();
    fireEvent.keyUp(document.body, { key: 'Enter' });
    expect(notes()).toHaveFocus();
  });

  it('after a click on the button', async () => {
    const user = await open();
    await user.click(screen.getByTestId('idle-warning-stay'));
    await vi.waitFor(() => expect(notes()).toHaveFocus());
  });

  it('at once when another tab answered', async () => {
    await open();
    await signal('other-tab');
    expect(notes()).toHaveFocus();
  });

  it('leaves a person alone who pressed on another field', async () => {
    const user = await open();
    await user.click(screen.getByLabelText('Name'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.getByLabelText('Name')).toHaveFocus();
  });
});

it('says that the session ends, keeps the focus, and the button does nothing then', async () => {
  const onStay = vi.fn();
  const { rerender } = render(<IdleWarningDialog remainingMs={1000} signingOut={false} onStay={onStay} />);
  const line = screen.getByRole('status');
  expect(line).toBeEmptyDOMElement();
  rerender(<IdleWarningDialog remainingMs={0} signingOut onStay={onStay} />);
  expect(line).not.toBeEmptyDOMElement();
  expect(screen.getByTestId('idle-warning-stay')).toHaveFocus();
  await userEvent.setup().keyboard('{Enter}');
  expect(onStay).not.toHaveBeenCalled();
});
