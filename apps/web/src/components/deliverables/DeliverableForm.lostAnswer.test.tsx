import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeliverableForm from './DeliverableForm';
import { showToast } from '../shared/Toast';
import { useAuthStore } from '../../stores/auth';

vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const toast = vi.mocked(showToast);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const LIST = '/orgs/org-1/deliverables';
const made = (over: object = {}) => ({ id: 'd-new', name: 'Monthly report', contractId: 'ct-1', createdAt: new Date().toISOString(), ...over });

let list: object[];
let listFails: boolean;
let create: () => Promise<Response>;
let change: () => Promise<Response>;
const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
  if (path === LIST && init?.method === 'POST') return create();
  if (init?.method === 'PATCH') return change();
  if (path.startsWith(`${LIST}?`)) return listFails ? json({}, 503) : json({ data: list });
  return json({ data: [] });
});
const posts = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const onSaved = vi.fn();
const onUnknown = vi.fn();
const save = () => fireEvent.click(screen.getByTestId('deliverable-form-save'));

async function send() {
  const view = render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractId="ct-1" onSaved={onSaved} onUnknown={onUnknown} onCancel={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
  save();
  await waitFor(() => expect(posts()).toBe(1));
  return view;
}

describe('DeliverableForm: a save without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    list = [];
    listFails = false;
    change = async () => json({ data: [] });
  });

  it('lost after the server: says that it was saved, and closes as after a success', async () => {
    create = async () => { list = [made({ id: 'other', contractId: null }), made()]; throw new TypeError('Failed to fetch'); };
    await send();
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'd-new' })));
    expect(toast.mock.calls).toEqual([[{ type: 'success', message: expect.stringMatching(/"Monthly report" is in the list: it was saved/) }]]);
  });

  it('lost before the server: says what is known, keeps the text, and can be saved again', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    expect(await screen.findByText(/the new entry is not in the list/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.queryByTestId('deliverable-form-error')).toBeNull();
    expect(screen.getByLabelText('Name')).toHaveValue('Monthly report');
    create = async () => json({ data: made() }, 201);
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('deliverable-form-lost')).toBeNull();
  });

  it('a row that came after the look is found by the next press, which makes no second one', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [made()];
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(posts()).toBe(1);
  });

  it('found after the form was changed: the form stays with the change, and the next press changes that one', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [made({ cadence: 'monthly', anchorDueDate: (screen.getByLabelText('First due date') as HTMLInputElement).value })];
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Quarterly report' } });
    save();
    expect(await screen.findByText(/"Monthly report" was saved as you sent it before/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onUnknown).toHaveBeenCalledTimes(1);
    save();
    await waitFor(() => expect(fetcher.mock.calls.some(([path, init]) => path === `${LIST}/d-new` && init?.method === 'PATCH' && String(init.body).includes('Quarterly report'))).toBe(true));
    expect(posts()).toBe(1);
  });

  it('deleted by somebody after it was found: says so, keeps the text, and the next Save makes a new one', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [made({ cadence: 'monthly', anchorDueDate: (screen.getByLabelText('First due date') as HTMLInputElement).value })];
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Quarterly report' } });
    save();
    await screen.findByText(/"Monthly report" was saved as you sent it before/);
    list = [];
    change = async () => json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    save();
    expect(await screen.findByTestId('deliverable-form-error')).toHaveTextContent('"Monthly report" is no longer there. Saving now makes a new one.');
    expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/"Monthly report" is no longer there/) }]]);
    expect(onUnknown).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Name')).toHaveValue('Quarterly report');
    expect(posts()).toBe(1);
    create = async () => json({ data: made({ id: 'd-newer' }) }, 201);
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'd-newer' })));
    expect(posts()).toBe(2);
  });

  it('found after the cadence was changed, which nobody can change later: it offers to close without the change', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [made({ cadence: 'monthly', anchorDueDate: (screen.getByLabelText('First due date') as HTMLInputElement).value })];
    fireEvent.change(screen.getByLabelText('Cadence'), { target: { value: 'quarterly' } });
    save();
    expect(await screen.findByText(/Another one needs a different name/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Quarterly report' } });
    expect(screen.getByText(/Saving now makes another one/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Cadence'), { target: { value: 'monthly' } });
    expect(screen.getByText(/Saving now changes that entry/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close without my change' }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'd-new' }));
    expect(posts()).toBe(1);
  });

  it('a deliverable of the same name that a colleague made at this moment is not this one', async () => {
    useAuthStore.setState({ user: { id: 'me' } as never });
    create = async () => { list = [made({ createdBy: 'colleague' })]; throw new TypeError('Failed to fetch'); };
    await send();
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('holds the button, with the reason, until the list could be read', async () => {
    create = async () => { list = [made()]; listFails = true; return new Response('<html>', { status: 504 }); };
    await send();
    expect(await screen.findByText(/the list could not be read/)).toBeInTheDocument();
    const button = screen.getByTestId('deliverable-form-save');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toBeEnabled();
    expect(button).toHaveAccessibleDescription(/No answer came back/);
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    save();
    fireEvent.submit(screen.getByTestId('deliverable-form'));
    await act(async () => {});
    expect(posts()).toBe(1);
    listFails = false;
    fireEvent.click(screen.getByTestId('deliverable-form-lost-retry'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('a form that was closed before the answer got lost: says so once, and calls nobody back', async () => {
    let lose!: () => void;
    create = () => new Promise((_, reject) => { lose = () => { list = [made()]; reject(new TypeError('Failed to fetch')); }; });
    const { unmount } = await send();
    unmount();
    await act(async () => lose());
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether "Monthly report" was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onUnknown).toHaveBeenCalledTimes(1);
  });

  it('closed while it is not known: says so once, and has the list read again', async () => {
    create = async () => { listFails = true; throw new TypeError('Failed to fetch'); };
    const { unmount } = await send();
    await screen.findByText(/and the list could not be read/);
    unmount();
    expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether "Monthly report" was saved/) }]]);
    expect(onUnknown).toHaveBeenCalledTimes(1);
  });

  it('a refusal stays as it was', async () => {
    create = async () => json({ error: 'Name taken', code: 'DUPLICATE_NAME' }, 409);
    await send();
    expect(await screen.findByTestId('deliverable-form-error')).toBeInTheDocument();
    expect(screen.queryByTestId('deliverable-form-lost')).toBeNull();
    expect(fetcher.mock.calls.some(([path]) => path.startsWith(`${LIST}?`))).toBe(false);
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    create = () => new Promise((resolve) => { answer = resolve; });
    await send();
    expect(screen.getByTestId('deliverable-form-save')).toBeDisabled();
    expect(screen.queryByTestId('deliverable-form-lost')).toBeNull();
    await act(async () => answer(json({ data: made() }, 201)));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
