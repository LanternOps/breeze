import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AutomationForm from './AutomationForm';

const writeText = vi.fn();
const field = () => screen.getByLabelText('Webhook Secret') as HTMLInputElement;
const makeOne = () => fireEvent.click(screen.getByRole('button', { name: 'Make one' }));
const copyButton = () => screen.getByRole('button', { name: 'Copy secret' });
const save = () => fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
const NEEDED = 'A webhook job needs a secret. Type one, or choose “Make one”.';

function open(defaultValues: Record<string, unknown> = {}, webhookSecretStored?: boolean) {
  const onSubmit = vi.fn();
  render(<AutomationForm onSubmit={onSubmit} webhookSecretStored={webhookSecretStored} defaultValues={{ name: 'A', actions: [{ type: 'execute_command', command: 'echo 1' }], ...defaultValues }} />);
  return onSubmit;
}
const newWebhookJob = () => {
  const onSubmit = open();
  fireEvent.click(screen.getByRole('button', { name: /HTTP webhook/i }));
  return onSubmit;
};

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.assign(Object.create(window.navigator), { clipboard: { writeText } }));
});
afterEach(() => vi.unstubAllGlobals());

describe('AutomationForm — the secret of a webhook (#14905)', () => {
  it.each(['', '   ', '********'])('a new webhook job with %j for a secret is held, and the field says why', async (value) => {
    const onSubmit = newWebhookJob();
    expect(field()).toBeRequired();
    expect(field()).toHaveAccessibleDescription(/^Required\./);
    fireEvent.change(field(), { target: { value } });
    save();
    expect(await screen.findByText(NEEDED)).toBeInTheDocument();
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription(expect.stringContaining(NEEDED));
    await waitFor(() => expect(field()).toHaveFocus());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('"Make one" fills in a long random secret that is seen, copied and saved', async () => {
    const onSubmit = newWebhookJob();
    save();
    await screen.findByText(NEEDED);
    makeOne();
    await waitFor(() => expect(screen.queryByText(NEEDED)).toBeNull());
    const first = field().value;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(field().type).toBe('text');

    fireEvent.click(copyButton());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(first));
    expect(await screen.findByRole('status')).toHaveTextContent('Copied');

    makeOne();
    expect(field().value).not.toBe(first);
    // What was copied is not what stands there now.
    await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement());

    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].webhookSecret).toBe(field().value);
  });

  it('copies what the server keeps: the secret without the blanks around it', async () => {
    newWebhookJob();
    fireEvent.change(field(), { target: { value: '   ' } });
    expect(copyButton()).toBeDisabled();
    fireEvent.change(field(), { target: { value: '  my-secret ' } });
    fireEvent.click(copyButton());
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('my-secret'));
    expect(await screen.findByRole('status')).toHaveTextContent('Copied');
  });

  it('says that a copy did not work', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    newWebhookJob();
    expect(copyButton()).toBeDisabled();
    makeOne();
    fireEvent.click(copyButton());
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('The secret could not be copied. Select it and copy it by hand.'));
  });

  it('a copy that is answered after the secret changed is not called copied', async () => {
    let answer: () => void = () => {};
    writeText.mockReturnValue(new Promise<void>((resolve) => { answer = resolve; }));
    newWebhookJob();
    makeOne();
    fireEvent.click(copyButton());
    makeOne();
    await act(async () => answer());
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('on a saved webhook job an empty field keeps the secret, and says so', async () => {
    const onSubmit = open({ triggerType: 'webhook', webhookSecret: undefined });
    expect(field()).not.toBeRequired();
    expect(field()).toHaveAccessibleDescription(/^Leave it empty to keep the present secret\./);
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it('a saved webhook job that is known to have no secret needs one', async () => {
    const onSubmit = open({ triggerType: 'webhook' }, false);
    expect(field()).toBeRequired();
    save();
    expect(await screen.findByText(NEEDED)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('a saved job of another kind that becomes a webhook job needs one', async () => {
    const onSubmit = open({ triggerType: 'manual' });
    fireEvent.click(screen.getByRole('button', { name: /HTTP webhook/i }));
    save();
    expect(await screen.findByText(NEEDED)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('a job of another kind is not held by it', async () => {
    const onSubmit = newWebhookJob();
    fireEvent.click(screen.getByRole('button', { name: /^Manual/i }));
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });
});
