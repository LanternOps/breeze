// What the window says once the server has made the asset, or has not answered.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ManualAssetModal, { type ManualAssetModalProps } from './ManualAssetModal';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = 'aaaaaaaa-1111-1111-1111-111111111111';
const SITE = 'bbbbbbbb-1111-1111-1111-111111111111';

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

const made = {
  id: 'new-1', deviceClass: 'manual', orgId: ORG, siteId: SITE, hostname: 'Spare phone', displayName: 'Spare phone',
  assetType: 'phone', serialNumber: 'SN-1', tags: [], notes: 'In the drawer',
};
const duplicate = (existing?: unknown) => ({
  ...made,
  warnings: [{ code: 'DUPLICATE_SERIAL', message: 'An asset with this serial number already exists in this organization', ...(existing ? { existing } : {}) }],
});
const TWIN = { id: 'twin-1', name: 'Loaner phone', siteId: SITE, opens: { kind: 'manual', id: 'twin-1' } };

let answer: () => Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([url, init]) => String(url) === '/devices/manual' && init?.method === 'POST');

const props: ManualAssetModalProps = {
  isOpen: true, onClose: vi.fn(), onSaved: vi.fn(), organizationId: ORG,
  orgs: [{ id: ORG, name: 'Organization A' }], sites: [{ id: SITE, name: 'HQ', orgId: ORG }], existing: null, linkableDevices: [],
};

function create() {
  const view = render(<ManualAssetModal {...props} />);
  fireEvent.change(screen.getByTestId('manual-asset-name'), { target: { value: 'Spare phone' } });
  fireEvent.click(screen.getByTestId('manual-asset-submit'));
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/devices/manual' && init?.method === 'POST') return answer();
    if (url.startsWith('/devices/manual?')) return json({ data: [{ ...made, id: 'twin-1', hostname: 'Loaner phone', displayName: 'Loaner phone' }] });
    return json({ data: [] });
  });
});

describe('ManualAssetModal — after the asset was made', () => {
  it('says so and offers to open it or to close, never to create it again', async () => {
    answer = async () => json(duplicate(TWIN), 201);
    create();
    const notice = await screen.findByTestId('manual-asset-created');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent('Spare phone was created.');
    await waitFor(() => expect(notice).toHaveFocus());
    expect(screen.queryByTestId('manual-asset-submit')).toBeNull();
    expect(screen.queryByTestId('manual-asset-name')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(props.onSaved).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('opens the new asset for editing: what is saved then changes it and makes no second one', async () => {
    answer = async () => json(duplicate(TWIN), 201);
    create();
    fireEvent.click(await screen.findByTestId('manual-asset-open-created'));
    const name = screen.getByTestId('manual-asset-name');
    expect(name).toHaveValue('Spare phone');
    expect(name).toHaveFocus();
    expect(screen.getByTestId('manual-asset-notes')).toHaveValue('In the drawer');
    fireEvent.click(screen.getByTestId('manual-asset-submit'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/devices/manual/new-1' && init?.method === 'PATCH')).toBe(true));
    expect(posts()).toHaveLength(1);
  });

  it('names the other manual asset and opens it', async () => {
    answer = async () => json(duplicate(TWIN), 201);
    create();
    fireEvent.click(await screen.findByRole('button', { name: 'Loaner phone' }));
    await waitFor(() => expect(screen.getByTestId('manual-asset-name')).toHaveValue('Loaner phone'));
  });

  it('says that the other asset could not be opened, and stays', async () => {
    answer = async () => json(duplicate(TWIN), 201);
    create();
    await screen.findByTestId('manual-asset-created');
    fetchMock.mockResolvedValue(json({}, 500));
    fireEvent.click(screen.getByRole('button', { name: 'Loaner phone' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Loaner phone could not be opened.');
    expect(screen.getByTestId('manual-asset-created')).toBeInTheDocument();
  });

  it('links to the device that the other asset is linked with', async () => {
    answer = async () => json(duplicate({ ...TWIN, opens: { kind: 'device', id: 'dev-9' } }), 201);
    create();
    expect(await screen.findByRole('link', { name: 'Loaner phone' })).toHaveAttribute('href', '/devices/dev-9');
  });

  it('names one that nothing opens without a link, and one the person may not see not at all', async () => {
    answer = async () => json(duplicate({ ...TWIN, opens: null }), 201);
    const { unmount } = create();
    expect(await screen.findByTestId('manual-asset-duplicate-warning')).toHaveTextContent('Loaner phone');
    expect(screen.queryByRole('button', { name: 'Loaner phone' })).toBeNull();
    unmount();
    answer = async () => json(duplicate(), 201);
    create();
    expect(await screen.findByTestId('manual-asset-duplicate-warning')).toHaveTextContent('Another asset in this organization already has this serial number.');
  });

  it('starts empty when it is opened again', async () => {
    answer = async () => json(duplicate(TWIN), 201);
    const { rerender } = create();
    await screen.findByTestId('manual-asset-created');
    rerender(<ManualAssetModal {...props} isOpen={false} />);
    rerender(<ManualAssetModal {...props} />);
    expect(screen.queryByTestId('manual-asset-created')).toBeNull();
    expect(screen.getByTestId('manual-asset-name')).toHaveValue('');
  });

  it('an answer for a window that was closed meanwhile leaves the next one alone', async () => {
    let arrive!: (response: Response) => void;
    answer = () => new Promise((resolve) => { arrive = resolve; });
    const { rerender } = create();
    rerender(<ManualAssetModal {...props} isOpen={false} />);
    rerender(<ManualAssetModal {...props} />);
    fireEvent.change(screen.getByTestId('manual-asset-name'), { target: { value: 'Another one' } });
    expect(screen.getByTestId('manual-asset-submit')).toBeEnabled();
    await act(async () => arrive(json(made, 201)));
    expect(props.onSaved).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('manual-asset-name')).toHaveValue('Another one');
  });
});

describe('ManualAssetModal — no answer', () => {
  it.each([
    ['the request got no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a gateway gave up waiting', () => Promise.resolve(json({}, 504))],
    ['a proxy timed out', () => Promise.resolve(json({}, 524))],
  ])('%s: it is open whether the asset was made', async (_name, reply) => {
    answer = reply;
    create();
    expect(await screen.findByTestId('manual-asset-unknown')).toHaveTextContent(/may have been created/);
    expect(screen.getByTestId('manual-asset-unknown')).toHaveAttribute('role', 'alert');
    // The list behind is read again, so that the person can look.
    expect(props.onSaved).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Failed to create the manual asset.' }));
    expect(screen.getByTestId('manual-asset-name')).toHaveValue('Spare phone');
    // It speaks of what was sent, also while the next one is typed.
    fireEvent.change(screen.getByTestId('manual-asset-name'), { target: { value: 'Other' } });
    expect(screen.getByTestId('manual-asset-unknown')).toHaveTextContent('Spare phone');
  });

  it('says it as a message when the window was closed meanwhile, and never that it failed', async () => {
    let lose!: (reason: unknown) => void;
    answer = () => new Promise((_resolve, reject) => { lose = reject; });
    const { rerender } = create();
    rerender(<ManualAssetModal {...props} isOpen={false} />);
    await act(async () => lose(new TypeError('Failed to fetch')));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/Spare phone may have been created/) });
  });

  it('a refusal says that nothing was made', async () => {
    answer = async () => json({ error: 'Target site not found' }, 400);
    create();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('manual-asset-unknown')).toBeNull();
    expect(props.onSaved).not.toHaveBeenCalled();
  });
});

describe('ManualAssetModal — tags follow the rule of the device page', () => {
  const sentTags = (method: string) =>
    JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === method)![1]!.body)).tags;

  it('stores them in small letters, each one once', async () => {
    answer = async () => json(made, 201);
    render(<ManualAssetModal {...props} />);
    fireEvent.change(screen.getByTestId('manual-asset-name'), { target: { value: 'x' } });
    fireEvent.change(screen.getByTestId('manual-asset-tags'), { target: { value: ' VIP, vip, Front Desk,' } });
    fireEvent.click(screen.getByTestId('manual-asset-submit'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sentTags('POST')).toEqual(['vip', 'front desk']);
  });

  it.each([
    ['left alone', null, ['VIP', 'Floor 1, left']],
    ['with one added', 'VIP, New', ['VIP', 'new']],
    ['with a comma in it and one added', 'VIP, Floor 1, left, New', ['VIP', 'Floor 1, left', 'new']],
  ])('does not rewrite a tag that the asset has: %s', async (_name, typed, expected) => {
    const existing = { ...made, tags: typed === 'VIP, New' ? ['VIP'] : ['VIP', 'Floor 1, left'] } as unknown as ManualAssetModalProps['existing'];
    render(<ManualAssetModal {...props} existing={existing} />);
    if (typed !== null) fireEvent.change(screen.getByTestId('manual-asset-tags'), { target: { value: typed } });
    fireEvent.click(screen.getByTestId('manual-asset-submit'));
    await waitFor(() => expect(sentTags('PATCH')).toEqual(expected));
  });
});
