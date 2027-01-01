import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import SiteForm from './SiteForm';

// Issue #2856: this form's timezone control was a 10-entry hardcoded <select>
// with no Europe/Paris, so a French self-hoster creating their first site could
// not pick their own zone. TimezoneSelect covers the picker's own behaviour;
// what these tests pin is the wiring — that the picked zone actually reaches
// onSubmit through react-hook-form's Controller, and that a stored zone
// arriving via defaultValues survives (the invariant the removed `zones`
// workaround effect used to hold).

describe('SiteForm timezone', () => {
  it('submits a zone that was absent from the old hardcoded list', async () => {
    const onSubmit = vi.fn();
    render(<SiteForm onSubmit={onSubmit} />);

    fireEvent.change(screen.getByLabelText('Site name'), { target: { value: 'Paris HQ' } });
    fireEvent.click(screen.getByTestId('site-timezone-trigger'));
    fireEvent.change(screen.getByTestId('site-timezone-search'), { target: { value: 'paris' } });
    fireEvent.click(screen.getByTestId('site-timezone-option-Europe/Paris'));

    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: 'Paris HQ',
      timezone: 'Europe/Paris',
    });
  });

  it('defaults to UTC and submits it unchanged when the user picks nothing', async () => {
    const onSubmit = vi.fn();
    render(<SiteForm onSubmit={onSubmit} />);

    expect(screen.getByTestId('site-timezone-trigger')).toHaveTextContent('UTC');
    fireEvent.change(screen.getByLabelText('Site name'), { target: { value: 'HQ' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ timezone: 'UTC' });
  });

  it('renders and preserves a defaultValue zone the old list did not contain', async () => {
    const onSubmit = vi.fn();
    render(<SiteForm onSubmit={onSubmit} defaultValues={{ name: 'Madrid', timezone: 'Europe/Madrid' }} />);

    // The removed workaround effect existed because a native <select> silently
    // fell back to its first option here; the value must still show up as-is.
    expect(screen.getByTestId('site-timezone-trigger')).toHaveTextContent('Europe/Madrid');

    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ timezone: 'Europe/Madrid' });
  });
});

describe('SiteForm while it saves', () => {
  const submits = () => screen.getByTestId('site-form-submit');

  it('the button keeps the focus, and neither it nor Enter in a field sends again', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const { rerender } = render(<SiteForm onSubmit={onSubmit} defaultValues={{ name: 'HQ' }} loading={false} />);
    submits().focus();
    rerender(<SiteForm onSubmit={onSubmit} defaultValues={{ name: 'HQ' }} loading />);
    expect(submits()).toHaveFocus();
    expect(submits()).toBeEnabled();
    expect(submits()).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    await user.type(screen.getByLabelText('Site name'), '{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();

    rerender(<SiteForm onSubmit={onSubmit} defaultValues={{ name: 'HQ' }} loading={false} />);
    await user.click(submits());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it('two presses in a row send once', async () => {
    const onSubmit = vi.fn(() => new Promise<void>(() => {}));
    render(<SiteForm onSubmit={onSubmit} defaultValues={{ name: 'HQ' }} loading={false} />);
    fireEvent.click(submits());
    fireEvent.click(submits());
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('Cancel waits too', () => {
    const onCancel = vi.fn();
    const { rerender } = render(<SiteForm onCancel={onCancel} loading />);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(cancel);
    expect(onCancel).not.toHaveBeenCalled();
    rerender(<SiteForm onCancel={onCancel} loading={false} />);
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('SiteForm with a field that is not right', () => {
  it('the field says what is wrong with it', async () => {
    render(<SiteForm onSubmit={vi.fn()} defaultValues={{ contactEmail: 'nobody' }} />);
    const name = screen.getByLabelText('Site name');
    expect(name).not.toHaveAttribute('aria-describedby');
    // Not through the button: the browser's own check of the e-mail field comes before it.
    fireEvent.submit(name.closest('form')!);
    await waitFor(() => expect(name).toBeInvalid());
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription(/required/i);
    expect(screen.getByLabelText('Email')).toBeInvalid();
    expect(screen.getByLabelText('Email')).toHaveAccessibleDescription(/email/i);
  });
});
