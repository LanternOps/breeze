/**
 * #12777: a failed Add/Edit Version submit must surface the error beside the
 * submit button (where the user is looking) and as a toast — not only in the
 * banner above the long form.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('SoftwareVersionManager submit error visibility (#12777)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    uploadMock.mockReset();
    toastMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ data: [] })));
  });

  it('shows a failed upload next to the submit button and toasts it', async () => {
    uploadMock.mockResolvedValue(jsonResponse({}, false, 502));
    render(<SoftwareVersionManager catalogId="cat-1" embedded />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /add version/i })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: /add version/i }));
    fireEvent.change(screen.getByPlaceholderText('e.g. 1.0.0'), { target: { value: '2.0.0' } });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File([new Uint8Array(16)], 'installer.msi')] },
    });
    fireEvent.submit(fileInput.closest('form')!);

    const inline = await screen.findByTestId('version-form-error');
    expect(inline).toHaveTextContent('HTTP 502');
    expect(inline).toHaveAttribute('role', 'alert');
    // Same action area as the Cancel/submit buttons, inside the form.
    const actionRow = screen.getByTestId('version-form-cancel').closest('form')!;
    expect(within(actionRow).getByTestId('version-form-error')).toBe(inline);
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('HTTP 502') }),
    );
    // Shown once (inline), not duplicated in the banner above the form.
    expect(screen.getAllByText(/HTTP 502/)).toHaveLength(1);
  });

  describe('with an existing version', () => {
    const EXISTING = {
      id: 'ver-1',
      version: '1.2.3',
      releaseDate: '2026-01-01T00:00:00Z',
      architecture: 'x64',
      fileType: 'msi',
      isLatest: true,
      downloadUrl: 'https://dl.example.com/app-1.2.3.msi',
    };

    async function renderWithVersion() {
      fetchMock.mockImplementation((url: string, opts?: RequestInit) => {
        if (/\/versions\/ver-1$/.test(String(url)) && opts?.method === 'PATCH') {
          return Promise.resolve(jsonResponse({ error: 'patch refused' }, false, 400));
        }
        if (/\/versions$/.test(String(url)) && opts?.method === 'POST') {
          return Promise.resolve(jsonResponse({ error: 'create refused' }, false, 400));
        }
        if (String(url).startsWith('/custom-fields')) {
          return Promise.resolve(jsonResponse({ data: [] }));
        }
        return Promise.resolve(jsonResponse({ data: [EXISTING] }));
      });
      render(<SoftwareVersionManager catalogId="cat-1" embedded />);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /add version/i })).toBeInTheDocument(),
      );
    }

    it('shows an edit PATCH failure inline and toasts it', async () => {
      await renderWithVersion();
      fireEvent.click(screen.getByTestId('version-edit-ver-1'));
      fireEvent.submit(screen.getByPlaceholderText('e.g. 1.0.0').closest('form')!);

      expect(await screen.findByTestId('version-form-error')).toHaveTextContent('patch refused');
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'patch refused' }),
      );
    });

    it('does not carry a failed create error into the edit form', async () => {
      await renderWithVersion();
      fireEvent.click(screen.getByRole('button', { name: /add version/i }));
      fireEvent.submit(screen.getByPlaceholderText('e.g. 1.0.0').closest('form')!);
      expect(await screen.findByTestId('version-form-error')).toHaveTextContent('create refused');

      fireEvent.click(screen.getByTestId('version-edit-ver-1'));
      expect(screen.queryByTestId('version-form-error')).not.toBeInTheDocument();
    });
  });
});
