/**
 * The latest version is what the deployment wizard offers first and what a
 * policy installs by itself, so changing it is asked first and answered after.
 * Adding and editing a version say that they worked.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SoftwareVersionManager from './SoftwareVersionManager';
import { fetchWithAuth } from '../../stores/auth';
import { uploadPackageVersion } from '../../lib/softwarePackageUpload';
import { showToast } from '../shared/Toast';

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
  await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  expect(toastMock.mock.calls.at(-1)![0].message).toBe('Version: Too long');
});
