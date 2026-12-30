import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BaselineFormModal, { type Baseline } from './BaselineFormModal';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn()
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const orgStoreState: {
  currentOrgId: string | null;
  organizations: unknown[];
  organizationsLoaded: boolean;
  allOrgs: boolean;
  error: string | null;
} = {
  currentOrgId: 'org-1',
  organizations: [{ id: 'org-1', name: 'Acme' }],
  organizationsLoaded: true,
  allOrgs: false,
  error: null
};

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) =>
    selector ? selector(orgStoreState) : orgStoreState
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function okResponse(): Response {
  return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
}

function submittedBody(): Record<string, unknown> {
  const [, init] = fetchWithAuthMock.mock.calls[0] as [string, RequestInit];
  return JSON.parse(String(init.body));
}

const existing: Baseline = {
  id: 'baseline-1',
  orgId: 'org-other',
  name: 'Windows CIS L1',
  osType: 'windows',
  profile: 'cis_l1',
  settings: {},
  isActive: true,
  createdBy: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
};

describe('BaselineFormModal org scoping', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    fetchWithAuthMock.mockResolvedValue(okResponse());
  });

  it('sends the selected org when creating a baseline', async () => {
    render(<BaselineFormModal baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New Baseline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ orgId: 'org-1', name: 'New Baseline' });
  });

  // The bug: the update path matches on (id, orgId) and 404s when they diverge,
  // so sending the header selection breaks editing a baseline from another org.
  it('sends the baseline own org when editing, not the selected org', async () => {
    render(<BaselineFormModal baseline={existing} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ id: 'baseline-1', orgId: 'org-other' });
  });

  // Fleet view (no org selected) is the other half of the same bug: the edit
  // used to send no orgId at all, so a multi-org partner got a 400/404.
  it('still sends the baseline own org when editing from fleet view', async () => {
    orgStoreState.currentOrgId = null;
    render(<BaselineFormModal baseline={existing} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ id: 'baseline-1', orgId: 'org-other' });
  });

  // The API needs an organization for a new baseline: the form asks before it is filled in.
  it('asks for the organization of a new baseline with all organizations in view', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = true;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Contoso' }];
    render(<BaselineFormModal baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New Baseline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose the organization this baseline is for.');
    expect(fetchWithAuthMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'org-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ orgId: 'org-2', name: 'New Baseline' });
  });

  it('drops the stored settings with the system they were for, and keeps what was typed', () => {
    const settings = { 'auditpol:Logon': 'Success' };
    render(<BaselineFormModal baseline={{ ...existing, settings }} onClose={vi.fn()} onSaved={vi.fn()} />);
    const field = screen.getByLabelText('Settings (JSON)') as HTMLTextAreaElement;
    expect(field.value).toContain('auditpol:Logon');
    fireEvent.change(screen.getByLabelText('OS Type'), { target: { value: 'linux' } });
    expect(field.value).toBe('');
    fireEvent.change(screen.getByLabelText('OS Type'), { target: { value: 'windows' } });
    expect(field.value).toContain('auditpol:Logon');
    fireEvent.change(field, { target: { value: '{"mine":1}' } });
    fireEvent.change(screen.getByLabelText('Profile'), { target: { value: 'cis_l2' } });
    expect(field.value).toBe('{"mine":1}');
  });

  describe('edited settings and another system', () => {
    const stored = { ...existing, settings: { 'auditpol:Logon': 'Success' } };
    const edit = (baseline: Baseline | null = stored) => {
      render(<BaselineFormModal baseline={baseline} onClose={vi.fn()} onSaved={vi.fn()} />);
      const field = screen.getByLabelText('Settings (JSON)') as HTMLTextAreaElement;
      fireEvent.change(field, { target: { value: '{"auditpol:Logon":"Failure"}' } });
      fireEvent.change(screen.getByLabelText('OS Type'), { target: { value: 'linux' } });
      return { field, system: screen.getByLabelText('OS Type') as HTMLSelectElement };
    };

    it('asks before it replaces them, and keeps the system and the text on Cancel', () => {
      const { field, system } = edit();
      expect(screen.getByTestId('audit-baseline-os-confirm-dialog')).toHaveTextContent('The settings you typed are for Windows.');
      expect(system.value).toBe('windows');
      fireEvent.click(screen.getByRole('button', { name: 'Keep Windows' }));
      expect(system.value).toBe('windows');
      expect(field.value).toBe('{"auditpol:Logon":"Failure"}');
    });

    it('never stores the settings of the old system on the new one', async () => {
      const { field, system } = edit();
      fireEvent.click(screen.getByTestId('audit-baseline-os-confirm'));
      expect(system.value).toBe('linux');
      expect(field.value).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'Update' }));
      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
      expect(submittedBody()).toEqual({ id: 'baseline-1', orgId: 'org-other', osType: 'linux' });
    });

    it('asks for a new baseline too', () => {
      const { field, system } = edit(null);
      expect(system.value).toBe('windows');
      fireEvent.click(screen.getByTestId('audit-baseline-os-confirm'));
      expect([system.value, field.value]).toEqual(['linux', '']);
    });

    it('does not ask when the text is the stored one again', () => {
      render(<BaselineFormModal baseline={stored} onClose={vi.fn()} onSaved={vi.fn()} />);
      const field = screen.getByLabelText('Settings (JSON)') as HTMLTextAreaElement;
      const text = field.value;
      fireEvent.change(field, { target: { value: '{}' } });
      fireEvent.change(field, { target: { value: text } });
      fireEvent.change(screen.getByLabelText('OS Type'), { target: { value: 'linux' } });
      expect(screen.queryByTestId('audit-baseline-os-confirm-dialog')).toBeNull();
      expect(field.value).toBe('');
    });
  });

  it('says which active baseline goes off when this one is saved as active', () => {
    const other = { ...existing, id: 'b-2', orgId: 'org-other', name: 'Old one' };
    render(<BaselineFormModal baseline={{ ...existing, isActive: false }} baselines={[other]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('audit-baseline-switches-off')).toBeNull();
    fireEvent.click(screen.getByLabelText('Active'));
    expect(screen.getByTestId('audit-baseline-switches-off')).toHaveTextContent('This switches off Old one:');
  });

  it.each([
    ['only the name when only that was changed', 'Name', 'Renamed', { name: 'Renamed' }],
    ['empty settings for the template when the field was emptied', 'Settings (JSON)', '', { settings: {} }],
    ['the stored settings along with a change to custom', 'Profile', 'custom', { profile: 'custom', settings: { a: 'b' } }],
  ])('an update sends %s', async (_name, label, value, changed) => {
    render(<BaselineFormModal baseline={{ ...existing, settings: { a: 'b' } }} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toEqual({ id: 'baseline-1', orgId: 'org-other', ...changed });
  });
});
