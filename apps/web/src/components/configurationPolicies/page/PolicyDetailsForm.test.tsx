import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: showToastMock }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));

import PolicyDetailsForm from './PolicyDetailsForm';
import { fetchWithAuth } from '../../../stores/auth';
import { i18n } from '@/lib/i18n';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 400, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const initial = { name: 'Workstations', description: 'All desks' };

describe('PolicyDetailsForm (#12469)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });

  it('the details form saves through runAction and Cancel restores', async () => {
    const onSaved = vi.fn();
    const onCancel = vi.fn();
    const onDirtyChange = vi.fn();
    fetchMock.mockResolvedValueOnce(json({ error: 'Name already taken' }, false));
    render(
      <PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={onCancel} onDirtyChange={onDirtyChange} />,
    );
    const name = screen.getByLabelText('Name') as HTMLInputElement;
    const description = screen.getByLabelText('Description') as HTMLTextAreaElement;
    expect(name.value).toBe('Workstations');
    // Status is not edited here (#12470): Activate and Deactivate are its home.
    expect(screen.queryByLabelText('Status')).toBeNull();

    fireEvent.change(name, { target: { value: 'Desks' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // A refused save toasts through runAction and keeps what was typed.
    fireEvent.click(screen.getByTestId('config-policy-details-save'));
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Name already taken' })),
    );
    expect(onSaved).not.toHaveBeenCalled();
    expect(name.value).toBe('Desks');

    fetchMock.mockResolvedValueOnce(json({ id: 'pol-1', name: 'Desks' }));
    fireEvent.click(screen.getByTestId('config-policy-details-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ name: 'Desks', description: 'All desks' }));
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('/configuration-policies/pol-1');
    expect((init as RequestInit).method).toBe('PATCH');
    // Only what was changed, and no status in the body: a details save can never re-activate a policy
    // someone deactivated while the form was open.
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: 'Desks' });
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Policy details saved' }));
  });

  it('Cancel restores the saved values and closes without a request', () => {
    const onCancel = vi.fn();
    const onDirtyChange = vi.fn();
    render(
      <PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={vi.fn()} onCancel={onCancel} onDirtyChange={onDirtyChange} />,
    );
    const description = screen.getByLabelText('Description') as HTMLTextAreaElement;
    fireEvent.change(description, { target: { value: 'Changed' } });
    fireEvent.click(screen.getByTestId('config-policy-details-cancel'));
    expect(description.value).toBe('All desks');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clearing the description sends an empty string, so the API clears it', async () => {
    const onSaved = vi.fn();
    fetchMock.mockResolvedValueOnce(json({ id: 'pol-1' }));
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('config-policy-details-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body).toHaveProperty('description', '');
  });

  it('a failure after a successful save is not reported as a failed save', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 'pol-1' }));
    const onSaved = vi.fn(() => {
      throw new Error('parent blew up');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('config-policy-details-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    errors.mockRestore();
  });

  it('a blank name cannot be saved', () => {
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } });
    expect(screen.getByTestId('config-policy-details-save')).toBeDisabled();
  });

  const save = () => screen.getByTestId('config-policy-details-save');
  const typeName = (value: string) => fireEvent.change(screen.getByLabelText('Name'), { target: { value } });
  const toasts = (type: string) => showToastMock.mock.calls.map(([t]) => t).filter((t) => t.type === type).map((t) => t.message);
  const lostAnswer = () => Promise.reject(new TypeError('Failed to fetch'));

  it('nothing changed: no request', async () => {
    const onSaved = vi.fn();
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(initial));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a field that was not touched follows a new read, and is not sent back', async () => {
    fetchMock.mockResolvedValue(json({ id: 'pol-1' }));
    const form = (next: typeof initial) => <PolicyDetailsForm policyId="pol-1" initial={next} onSaved={vi.fn()} onCancel={vi.fn()} />;
    const { rerender } = render(form(initial));
    typeName('Desks');
    rerender(form({ name: 'Workstations', description: 'From somebody else' }));
    expect(screen.getByLabelText('Description')).toHaveValue('From somebody else');
    expect(screen.getByLabelText('Name')).toHaveValue('Desks');
    fireEvent.click(save());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({ name: 'Desks' });
  });

  it('lost after the server: the read shows it was saved, and it ends as a success', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementationOnce(lostAnswer).mockResolvedValueOnce(json({ id: 'pol-1', name: 'Desks', description: 'Newer' }));
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ name: 'Desks', description: 'All desks' }));
    expect(toasts('success')).toEqual(['Policy details saved']);
    expect(toasts('error')).toEqual([]);
  });

  it('lost before the server: says once that it was not saved, and keeps what was typed', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementationOnce(lostAnswer).mockResolvedValue(json({ id: 'pol-1', ...initial }));
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    expect(await screen.findByTestId('config-policy-details-error')).toHaveTextContent('what is stored is still without your change');
    expect(screen.getByLabelText('Name')).toHaveValue('Desks');
    expect(toasts('error')).toEqual([]);
    expect(onSaved).not.toHaveBeenCalled();
    expect(save()).toBeEnabled();
  });

  it('a slow server: what the first read does not show yet, the second one does', async () => {
    const onSaved = vi.fn();
    fetchMock
      .mockImplementationOnce(lostAnswer)
      .mockResolvedValueOnce(json({ id: 'pol-1', ...initial }))
      .mockResolvedValueOnce(json({ id: 'pol-1', name: 'Desks', description: 'All desks' }));
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('a read that says "too many requests" is no refusal: it is repeated', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementationOnce(lostAnswer).mockImplementation(async () => new Response('{}', { status: 429 }));
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByTestId('config-policy-not-known')).toHaveTextContent('The check got no answer either'));
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    fetchMock.mockResolvedValue(json({ id: 'pol-1', name: 'Desks', description: 'All desks' }));
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('the read fails too: Save waits with the reason, Cancel stays open, and Retry goes on', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementation(lostAnswer);
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    const retry = await screen.findByTestId('config-policy-not-known-retry');
    await waitFor(() => expect(retry).not.toHaveAttribute('aria-disabled'));
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(save()).not.toBeDisabled();
    expect(save()).toHaveAccessibleDescription(/it is not known whether this was saved/);
    expect(screen.getByTestId('config-policy-details-cancel')).toBeEnabled();
    fireEvent.click(save());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    fetchMock.mockResolvedValue(json({ id: 'pol-1', name: 'Desks', description: 'All desks' }));
    fireEvent.click(retry);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('a slow answer: Save works until it is there, and a second press sends nothing', async () => {
    let release!: (value: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const onSaved = vi.fn();
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    expect(save()).toBeDisabled();
    expect(save()).toHaveTextContent('Saving');
    fireEvent.submit(screen.getByTestId('config-policy-details-form'));
    release(json({ id: 'pol-1' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Cancel while it is not known: closes, and the page reads the policy again', async () => {
    const onSaved = vi.fn();
    const onCancel = vi.fn();
    fetchMock.mockImplementation(lostAnswer);
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={onSaved} onCancel={onCancel} />);
    typeName('Desks');
    fireEvent.click(save());
    await screen.findByTestId('config-policy-not-known-retry');
    fireEvent.click(screen.getByTestId('config-policy-details-cancel'));
    expect(onSaved).toHaveBeenCalledWith(initial);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('a page of a gateway with status 200 is no answer', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200 })).mockResolvedValue(json({ id: 'pol-1', ...initial }));
    render(<PolicyDetailsForm policyId="pol-1" initial={initial} onSaved={vi.fn()} onCancel={vi.fn()} />);
    typeName('Desks');
    fireEvent.click(save());
    expect(await screen.findByTestId('config-policy-details-error')).toHaveTextContent('what is stored is still without your change');
    expect(toasts('success')).toEqual([]);
  });
});
