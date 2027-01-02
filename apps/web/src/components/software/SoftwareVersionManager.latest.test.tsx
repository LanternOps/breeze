/**
 * The latest version is what the deployment wizard offers first and what a
 * policy installs by itself, so changing it is asked first and answered after.
 * Adding and editing a version say that they worked.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SoftwareVersionManager from './SoftwareVersionManager';
import { fetchWithAuth } from '../../stores/auth';
import { uploadPackageVersion } from '../../lib/softwarePackageUpload';
import { showToast } from '../shared/Toast';
import { LOCALE_STORAGE_KEY } from '@/lib/appearance';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/softwarePackageUpload', () => ({ uploadPackageVersion: vi.fn() }));
vi.mock('./DetectionRulesEditor', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const uploadMock = vi.mocked(uploadPackageVersion);
const toastMock = vi.mocked(showToast);

const json = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

const base = { releaseDate: '2026-01-01T00:00:00Z', architecture: 'x64', fileType: 'msi', downloadUrl: 'https://dl.example.com/app.msi' };
const NEW = { ...base, id: 'v-new', version: '2.0.0', isLatest: true };
const OLD = { ...base, id: 'v-old', version: '1.0.0', isLatest: false };
const OLDER = { ...base, id: 'v-older', version: '0.9.0', isLatest: false };

let versions: Array<Record<string, unknown>>;
let promote: (id: string) => Response | Promise<Response>;
let write: () => Response | Promise<Response>;

const promotions = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/promote')).map(([url]) => String(url));
const reads = () => fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/versions') && !init?.method).length;
const row = (version: string) => screen.getByRole('button', { name: `v${version}` }).closest('tr')!;

beforeEach(() => {
  fetchMock.mockReset();
  uploadMock.mockReset();
  toastMock.mockReset();
  versions = [NEW, OLD, OLDER];
  promote = (id) => {
    versions = versions.map((v) => ({ ...v, isLatest: v.id === id }));
    return json({ data: versions.find((v) => v.id === id) });
  };
  write = () => json({ data: { ...base, id: 'v-9', version: '3.0.0', isLatest: true } }, 201);
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path.startsWith('/custom-fields')) return json({ data: [] });
    const promoted = /\/versions\/([^/]+)\/promote$/.exec(path);
    if (promoted) return promote(promoted[1]);
    if (init?.method) return write();
    return json({ data: versions });
  });
});

async function renderLoaded(props: Record<string, unknown> = {}) {
  render(<SoftwareVersionManager catalogId="cat-1" packageName="Acme Reader" embedded {...props} />);
  await screen.findByRole('button', { name: 'v2.0.0' });
}
const ask = (version: string) => fireEvent.click(within(row(version)).getByRole('button', { name: /set as latest/i }));

describe('Set as latest', () => {
  it('asks first, and says which version of which package replaces which', async () => {
    await renderLoaded();
    ask('1.0.0');
    const dialog = await screen.findByTestId('version-latest-confirm');
    expect(dialog).toHaveTextContent('Version 1.0.0 of Acme Reader becomes the latest in place of 2.0.0.');
    expect(dialog).toHaveTextContent('policies and automations');
    expect(promotions()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByTestId('version-latest-confirm')).toBeNull();
    expect(promotions()).toEqual([]);
  });

  it('says that it worked, moves the mark and keeps the list on screen', async () => {
    await renderLoaded();
    ask('1.0.0');
    fireEvent.click(await screen.findByTestId('version-latest-confirm-submit'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Version 1.0.0 is now the latest' }),
    ));
    expect(screen.queryByTestId('software-versions-loading')).toBeNull();
    expect(promotions()).toEqual(['/software/catalog/cat-1/versions/v-old/promote']);
    await waitFor(() => expect(within(row('1.0.0')).queryByRole('button', { name: /set as latest/i })).toBeNull());
    expect(within(row('2.0.0')).getByRole('button', { name: /set as latest/i })).toBeInTheDocument();
    expect(screen.queryByTestId('version-latest-confirm')).toBeNull();
  });

  it('says why it was refused, and leaves the mark where the server has it', async () => {
    promote = () => json({ error: 'Version not found' }, 404);
    await renderLoaded();
    ask('1.0.0');
    const before = reads();
    fireEvent.click(await screen.findByTestId('version-latest-confirm-submit'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Version not found' }),
    ));
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(within(row('2.0.0')).queryByRole('button', { name: /set as latest/i })).toBeNull();
  });

  it('is not offered to a person who may not deploy, nor is adding a version', async () => {
    await renderLoaded({ canDeploy: false });
    expect(screen.queryByRole('button', { name: /set as latest/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /add version/i })).toBeNull();
    expect(screen.getByTestId('version-edit-v-old')).toBeInTheDocument();
    expect(row('2.0.0')).toHaveTextContent('Latest');
  });

  it('is disabled with the reason for a partner-wide package the person may not change', async () => {
    await renderLoaded({ ownerScope: 'partner', canManagePartnerWide: false });
    const button = within(row('1.0.0')).getByRole('button', { name: /set as latest/i });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringContaining('full-access partner admin'));
  });
});

describe('Delete a version (#13702)', () => {
  const removals = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => String(url));

  it('is offered for every version but the latest', async () => {
    await renderLoaded();
    expect(screen.queryByTestId('version-delete-v-new')).toBeNull();
    expect(screen.getByTestId('version-delete-v-old')).toBeEnabled();
    expect(screen.getByTestId('version-delete-v-older')).toBeEnabled();
  });

  it('asks first, then removes the row and says so', async () => {
    write = () => { versions = [NEW, OLDER]; return json({ success: true, id: 'v-old' }); };
    await renderLoaded();
    fireEvent.click(screen.getByTestId('version-delete-v-old'));
    expect(await screen.findByTestId('version-delete-confirm')).toHaveTextContent('Version 1.0.0 of Acme Reader is removed');
    expect(removals()).toEqual([]);
    fireEvent.click(screen.getByTestId('version-delete-confirm-submit'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Version 1.0.0 was deleted' }),
    ));
    expect(removals()).toEqual(['/software/catalog/cat-1/versions/v-old']);
    expect(screen.queryByRole('button', { name: 'v1.0.0' })).toBeNull();
    expect(screen.queryByTestId('version-delete-confirm')).toBeNull();
  });

  it('shows the deployments that keep the version, and leaves the row', async () => {
    const error = 'This version is kept for the history of 1 deployment: Rollout';
    write = () => json({ error, code: 'VERSION_HAS_DEPLOYMENTS' }, 409);
    await renderLoaded();
    fireEvent.click(screen.getByTestId('version-delete-v-old'));
    fireEvent.click(await screen.findByTestId('version-delete-confirm-submit'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: error })));
    expect(row('1.0.0')).toBeInTheDocument();
  });

  it('is not offered to a person who may not deploy, and is disabled without full partner access', async () => {
    await renderLoaded({ canDeploy: false });
    expect(screen.queryByTestId('version-delete-v-old')).toBeNull();
    cleanup();
    await renderLoaded({ ownerScope: 'partner', canManagePartnerWide: false });
    expect(screen.getByTestId('version-delete-v-old')).toBeDisabled();
  });
});

describe('A saved version', () => {
  const versionInput = () => screen.getByPlaceholderText('e.g. 1.0.0');

  it('says that the version was added and is now the latest', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /add version/i }));
    fireEvent.submit(versionInput().closest('form')!);
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Version 3.0.0 was added and is now the latest' }),
    ));
    expect(row('3.0.0')).toHaveTextContent('Latest');
  });

  it('says so for an uploaded file too', async () => {
    uploadMock.mockResolvedValue(json({ data: { ...base, id: 'v-9', version: '3.0.0', isLatest: true } }, 201));
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /add version/i }));
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.msi')] } });
    fireEvent.submit(versionInput().closest('form')!);
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Version 3.0.0 was added and is now the latest' }),
    ));
  });

  it('says nothing when the upload was cancelled', async () => {
    let finish!: (response: Response) => void;
    uploadMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /add version/i }));
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.msi')] } });
    fireEvent.submit(versionInput().closest('form')!);
    await waitFor(() => expect(uploadMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('version-form-cancel'));
    await act(async () => { finish(json({ data: { id: 'v-9', version: '3.0.0' } }, 201)); });
    await waitFor(() => expect(screen.getByRole('button', { name: /add version/i })).toBeEnabled());
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('says that an edited version was saved', async () => {
    write = () => json({ data: { ...OLD, version: '1.0.1' } });
    await renderLoaded();
    fireEvent.click(screen.getByTestId('version-edit-v-old'));
    fireEvent.submit(versionInput().closest('form')!);
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Version 1.0.1 was saved' }),
    ));
  });
});

describe('The question about the latest version', () => {
  it('names the architecture when two versions have the same number', async () => {
    versions = [NEW, { ...OLD, version: '2.0.0', architecture: 'arm64' }];
    render(<SoftwareVersionManager catalogId="cat-1" packageName="Acme Reader" embedded />);
    fireEvent.click(await screen.findByTestId('version-set-latest-v-old'));
    const question = screen.getByRole('dialog');
    expect(question).toHaveTextContent('Make version 2.0.0 (arm64) the latest?');
    expect(question).toHaveTextContent('in place of 2.0.0 (x64)');
    fireEvent.click(screen.getByTestId('version-latest-confirm-submit'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Version 2.0.0 (arm64) is now the latest' })));
  });

  it('names the automations, and cannot be left while the change runs', async () => {
    let answer!: (response: Response) => void;
    promote = () => new Promise((resolve) => { answer = resolve; });
    render(<SoftwareVersionManager catalogId="cat-1" packageName="Acme Reader" embedded />);
    fireEvent.click(await screen.findByTestId('version-set-latest-v-old'));
    expect(screen.getByRole('dialog')).toHaveTextContent('policies and automations');
    fireEvent.click(screen.getByTestId('version-latest-confirm-submit'));
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.keyDown(screen.getByTestId('version-latest-confirm-submit'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => { answer(json({ data: OLD })); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

it('says once what the server refused in an upload', async () => {
  uploadMock.mockResolvedValue(json({ error: 'version: Too long', details: { formErrors: [], fieldErrors: { version: ['Too long'] } } }, 400));
  await renderLoaded();
  fireEvent.click(screen.getByRole('button', { name: /add version/i }));
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.msi')] } });
  fireEvent.submit(screen.getByPlaceholderText('e.g. 1.0.0').closest('form')!);
  expect((await screen.findByTestId('version-form-error')).textContent).toBe('Version: Too long');
  expect(toastMock).not.toHaveBeenCalled();
});

describe('An added version without a clear answer', () => {
  type Upload = Parameters<typeof uploadPackageVersion>[0];
  const ADDED = { ...base, id: 'v-9', version: '3.0.0', isLatest: true };
  const lands = () => { versions = [ADDED, ...versions.map((v) => ({ ...v, isLatest: false }))]; };
  const submit = async (withFile: boolean) => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /add version/i }));
    const field = screen.getByPlaceholderText('e.g. 1.0.0');
    fireEvent.change(field, { target: { value: '3.0.0' } });
    if (withFile) fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.msi')] } });
    fireEvent.submit(field.closest('form')!);
  };
  /** Every byte is on the server, which now makes the version; it does not see that the client goes away. */
  const completing = (end: (options: Upload, reject: (err: Error) => void) => void) =>
    uploadMock.mockImplementation((options) => new Promise((_resolve, reject) => {
      options.onProgress?.(1, 1);
      end(options, reject);
    }));
  const onAbort = (options: Upload, reject: (err: Error) => void) =>
    options.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));

  it('is on screen as the latest when it was added although the upload was cancelled', async () => {
    completing(onAbort);
    await submit(true);
    await waitFor(() => expect(uploadMock).toHaveBeenCalled());
    lands();
    fireEvent.click(screen.getByTestId('version-form-cancel'));
    await waitFor(() => expect(within(row('3.0.0')).getByText('Latest')).toBeInTheDocument());
    expect(within(row('2.0.0')).queryByText('Latest')).toBeNull();
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Version 3.0.0 was added and is now the latest' }));
    expect(screen.queryByTestId('version-unclear')).toBeNull();
  });

  it('is said to be possible while the list does not show it, and can be checked again', async () => {
    completing(onAbort);
    await submit(true);
    await waitFor(() => expect(uploadMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('version-form-cancel'));
    expect(await screen.findByTestId('version-unclear')).toHaveTextContent('Version 3.0.0 may have been added all the same');
    lands();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(within(row('3.0.0')).getByText('Latest')).toBeInTheDocument());
    expect(screen.queryByTestId('version-unclear')).toBeNull();
  });

  it('is on screen, and its form gone, when the connection broke at the end of the upload', async () => {
    completing((_options, reject) => { lands(); reject(new Error('Failed to fetch')); });
    await submit(true);
    await waitFor(() => expect(within(row('3.0.0')).getByText('Latest')).toBeInTheDocument());
    expect(screen.queryByPlaceholderText('e.g. 1.0.0')).toBeNull();
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['the answer to a version with an address is lost', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a gateway answers in place of the server', () => new Response('<html>', { status: 504 })],
    ['a page of something else comes back as a success', () => new Response('<html>', { status: 200 })],
  ])('is said to be possible when %s', async (_case, answer) => {
    write = answer;
    await submit(false);
    expect(await screen.findByTestId('version-unclear')).toHaveTextContent('Version 3.0.0 may have been added all the same');
    // The typed version is kept.
    expect(screen.getByPlaceholderText('e.g. 1.0.0')).toHaveValue('3.0.0');
    expect(reads()).toBe(2);
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('is not suspected after a clear refusal, or a cancel before every byte was sent', async () => {
    write = () => json({ error: 'Version 3.0.0 already exists' }, 409);
    await submit(false);
    expect(await screen.findByTestId('version-form-error')).toHaveTextContent('already exists');
    expect(screen.queryByTestId('version-unclear')).toBeNull();
    fireEvent.click(screen.getByTestId('version-form-cancel'));

    uploadMock.mockImplementation((options) => new Promise((_resolve, reject) => {
      options.onProgress?.(0, 1);
      onAbort(options, reject);
    }));
    fireEvent.click(screen.getByRole('button', { name: /add version/i }));
    const field = screen.getByPlaceholderText('e.g. 1.0.0');
    fireEvent.change(field, { target: { value: '3.0.0' } });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.msi')] } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(uploadMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('version-form-cancel'));
    await act(async () => {});
    expect(screen.queryByTestId('version-unclear')).toBeNull();
  });
});

describe('The question about the latest version of a package from a package manager', () => {
  it('says that policies follow the package manager there', async () => {
    await renderLoaded({ packageManagers: ['winget', 'Homebrew'] });
    ask('1.0.0');
    expect(screen.getByRole('dialog')).toHaveTextContent('Where winget or Homebrew installs this package, policies follow it and not this mark.');
  });

  it('says nothing of it for other packages', async () => {
    await renderLoaded();
    ask('1.0.0');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('not this mark');
  });
});

it('the release date is in the language of the person, not in that of the browser', async () => {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
  try {
    versions = [{ ...NEW, releaseDate: '2026-07-08T12:00:00Z' }, OLD];
    await renderLoaded({ timezone: 'UTC' });
    expect(row('2.0.0')).toHaveTextContent('8.7.2026');
  } finally {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
  }
});
