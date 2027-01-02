import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AddinManifestFiles from './AddinManifestFiles';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const writeText = vi.fn();
const DOCS = 'https://docs.breezermm.com/features/ai-for-office/#give-the-add-ins-to-the-people';

const answer = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
const files = (...set: string[]) => ({
  data: ['excel', 'word', 'powerpoint', 'outlook'].map((app) => ({
    app, url: set.includes(app) ? `https://${app}.example.com/manifest.xml` : null,
  })),
});

describe('AddinManifestFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });

  it('shows the address of each of the four programs with Copy and Download', async () => {
    fetchMock.mockResolvedValue(answer(files('excel', 'word', 'powerpoint', 'outlook')));
    render(<AddinManifestFiles />);
    for (const [app, name] of [['excel', 'Excel'], ['word', 'Word'], ['powerpoint', 'PowerPoint'], ['outlook', 'Outlook']]) {
      const row = within(await screen.findByTestId(`ai-office-addin-${app}`));
      const url = `https://${app}.example.com/manifest.xml`;
      expect(row.getByText(name!)).toBeInTheDocument();
      expect(row.getByText(url)).toBeInTheDocument();
      expect(row.getByRole('button', { name: `Copy ${name}` })).toBeInTheDocument();
      const download = row.getByRole('link', { name: `Download ${name}` });
      expect(download).toHaveAttribute('href', url);
      expect(download).toHaveAttribute('download', `breeze-ai-${app}.xml`);
      // The file is on another address: a browser may open it, and must not leave the setup.
      expect(download).toHaveAttribute('target', '_blank');
      expect(download).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/client-ai/admin/addin-manifests']);
    expect(screen.queryByText(/not set on this server/)).toBeNull();
  });

  it('copies the address of the row that was pressed, and says so', async () => {
    fetchMock.mockResolvedValue(answer(files('excel', 'word')));
    render(<AddinManifestFiles />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy Word' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Word address copied' }));
    expect(writeText.mock.calls).toEqual([['https://word.example.com/manifest.xml']]);
  });

  it('says when the browser refused to copy', async () => {
    writeText.mockRejectedValue(new Error('refused'));
    fetchMock.mockResolvedValue(answer(files('excel')));
    render(<AddinManifestFiles />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy Excel' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });

  it('says in the row of a program that its address is not set, and links to the documentation once', async () => {
    fetchMock.mockResolvedValue(answer(files('excel')));
    render(<AddinManifestFiles />);
    const word = within(await screen.findByTestId('ai-office-addin-word'));
    expect(word.getByText('The address is not set on this server')).toBeInTheDocument();
    expect(word.queryByRole('button')).toBeNull();
    expect(word.queryByRole('link')).toBeNull();
    expect(screen.getByTestId('ai-office-addins-docs')).toHaveAttribute('href', DOCS);
  });

  it('says it once where no address is set at all', async () => {
    fetchMock.mockResolvedValue(answer(files()));
    render(<AddinManifestFiles />);
    expect(await screen.findAllByText('The address is not set on this server')).toHaveLength(1);
    expect(screen.queryByTestId('ai-office-addin-excel')).toBeNull();
    expect(screen.getByTestId('ai-office-addins-docs')).toHaveAttribute('href', DOCS);
  });

  it('a failed answer is no "not set": it says so and reads again', async () => {
    fetchMock.mockResolvedValueOnce(answer({ error: 'broken' }, 500)).mockResolvedValueOnce(answer(files('excel')));
    render(<AddinManifestFiles />);
    const error = await screen.findByTestId('ai-office-addins-error');
    expect(error).toHaveTextContent('The add-in addresses could not be loaded');
    expect(screen.queryByText(/not set on this server/)).toBeNull();
    fireEvent.click(within(error).getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByTestId('ai-office-addin-excel')).toBeInTheDocument();
  });

  it('an answer that comes after the step was left changes nothing', async () => {
    let finish: (res: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = render(<AddinManifestFiles />);
    unmount();
    await act(async () => finish(answer(files('excel'))));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
