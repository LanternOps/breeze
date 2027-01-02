/** Windows of a configuration policy ask before typed text is lost. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';

const onedrive = vi.hoisted(() => ({ fetchM365ConnectionStatus: vi.fn(), fetchOneDriveLibraries: vi.fn() }));
vi.mock('../../lib/api/onedrive', () => onedrive);
const copy = vi.hoisted(() => ({ copyPolicy: vi.fn(), previewCopy: vi.fn() }));
vi.mock('./page/copyPolicyApi', () => copy);
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })), registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', () => nav);

import CopyPolicyDialog from './page/CopyPolicyDialog';
import OneDriveLibraryPicker from './featureTabs/OneDriveLibraryPicker';

const onClose = vi.fn();
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(() => vi.clearAllMocks());

describe('a library typed by hand', () => {
  const win = { named: 'Add SharePoint library', onClose, cancel: () => screen.getByTestId('onedrive-picker-close') };
  const ID = 'tenantId=t&siteId=s&webId=w&listId=l';

  it('asks before the id or the name is lost; after Add nothing asks', async () => {
    onedrive.fetchM365ConnectionStatus.mockResolvedValue(false);
    render(<OneDriveLibraryPicker onAdd={() => {}} onClose={onClose} />);
    await screen.findByTestId('onedrive-picker-manual-id');
    expectClosesFreely(win);
    type('onedrive-picker-manual-id', ID);
    await expectAsks(win);
    type('onedrive-picker-manual-id', ' ');
    type('onedrive-picker-manual-id', ID);
    await expectAsks({ ...win, cancel: () => screen.getByRole('button', { name: 'Done' }) });
    type('onedrive-picker-manual-name', 'Finance');
    fireEvent.click(screen.getByTestId('onedrive-picker-manual-submit'));
    expectClosesFreely(win);
  });

  it('a search is no typed text', async () => {
    onedrive.fetchM365ConnectionStatus.mockResolvedValue(true);
    onedrive.fetchOneDriveLibraries.mockResolvedValue({ libraries: [], skippedSites: [] });
    render(<OneDriveLibraryPicker onAdd={() => {}} onClose={onClose} />);
    fireEvent.change(await screen.findByTestId('onedrive-picker-search'), { target: { value: 'fin' } });
    expectClosesFreely(win);
  });

  it('the text stays when the libraries are read again, and is in view', async () => {
    onedrive.fetchM365ConnectionStatus.mockRejectedValueOnce(new Error('down')).mockResolvedValue(true);
    onedrive.fetchOneDriveLibraries.mockResolvedValue({ libraries: [], skippedSites: [] });
    render(<OneDriveLibraryPicker onAdd={() => {}} onClose={onClose} />);
    await screen.findByTestId('onedrive-picker-manual-id');
    type('onedrive-picker-manual-id', ID);
    fireEvent.click(screen.getByTestId('onedrive-picker-error-retry'));
    await screen.findByTestId('onedrive-picker-search');
    expect(screen.getByTestId('onedrive-picker-manual-id')).toHaveValue(ID);
  });
});

describe('copy a policy', () => {
  const win = { named: 'Copy policy', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
  const show = () => render(
    <CopyPolicyDialog open onClose={onClose} source={{ id: 'p1', name: 'Workstations', orgId: null, parentPolicyId: null }}
      organizations={[{ id: 'org-1', name: 'Acme' }]} currentOrgId="org-1" creator="full_partner" />,
  );
  beforeEach(() => copy.previewCopy.mockResolvedValue({ ok: true, carried: [], dropped: [], notices: [] }));

  it('asks before the name is lost, not for the one it proposed', async () => {
    show();
    await screen.findByTestId('config-policy-copy-carried');
    expectClosesFreely(win);
    type('config-policy-copy-name', 'Laptops');
    await expectAsks(win);
    type('config-policy-copy-name', 'Workstations (copy)');
    expectClosesFreely(win);
  });

  it('another owner counts as well', async () => {
    show();
    type('config-policy-copy-owner', 'org-1');
    await screen.findByTestId('config-policy-copy-carried');
    await expectAsks(win);
  });

  it('stays while it copies and after a refusal, and goes to the copy without a question', async () => {
    let refuse!: (e: Error) => void;
    copy.copyPolicy.mockReturnValueOnce(new Promise((_, no) => { refuse = no; }));
    show();
    type('config-policy-copy-name', 'Laptops');
    await waitFor(() => expect(screen.getByTestId('config-policy-copy-confirm')).toBeEnabled());
    fireEvent.click(screen.getByTestId('config-policy-copy-confirm'));
    expectStays(win);
    await act(async () => refuse(new Error('no')));
    expect(screen.getByTestId('config-policy-copy-name')).toHaveValue('Laptops');
    expect(pageAsks()).toBe(true);
    copy.copyPolicy.mockResolvedValueOnce({ policyId: 'p2', dropped: [], notices: [] });
    nav.navigateTo.mockImplementation(() => { expect(pageAsks()).toBe(false); });
    await act(async () => { fireEvent.click(screen.getByTestId('config-policy-copy-confirm')); });
    expect(nav.navigateTo).toHaveBeenCalledWith('/configuration-policies/p2');
  });
});
