import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { UnsavedFormsContext } from '../settings/unsavedForms';
import CisBaselineForm from './CisBaselineForm';
import { fetchWithAuth } from '../../stores/auth';
import type { Baseline } from './types';

const user: { canManagePartnerWide?: boolean } = {};

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: typeof user }) => unknown) => selector({ user }),
  registerOrgIdProvider: vi.fn()
}));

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

// The shared capability gate (#2135). Mocked rather than driven through a forged
// JWT because the real hook reads useAuthStore out of the auth module this file
// already replaces — and because the rule itself is tested in
// hooks/useDefaultOwnerScope.test.ts, not here.
const ownerScopeState: {
  isPartnerScope: boolean;
  defaultOwnerScope: 'organization' | 'partner';
} = { isPartnerScope: false, defaultOwnerScope: 'organization' };

vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ownerScopeState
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
  partnerId: null,
  name: 'CIS Windows L1',
  osType: 'windows',
  level: 'l1',
  benchmarkVersion: '1.0.0',
  isActive: true,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
};

const partnerWide: Baseline = {
  ...existing,
  id: 'baseline-2',
  orgId: null,
  partnerId: 'partner-1'
};

/** Fills the two required fields so a create can actually submit. */
function fillRequiredFields(): void {
  fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Win L1' } });
  fireEvent.change(screen.getByLabelText(/benchmark version/i), { target: { value: '3.0.0' } });
}

describe('CisBaselineForm org scoping', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
    ownerScopeState.isPartnerScope = false;
    ownerScopeState.defaultOwnerScope = 'organization';
    fetchWithAuthMock.mockResolvedValue(okResponse());
  });

  // The bug: POST /cis/baselines takes its org from the JSON body only, and
  // requires an explicit one for a non-org-scoped token. fetchWithAuth's
  // auto-injected ?orgId= does not satisfy it, so a multi-org partner got
  // "orgId is required when partner has multiple organizations".
  it('sends the selected org when creating a baseline', async () => {
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Win L1' } });
    fireEvent.change(screen.getByLabelText(/benchmark version/i), { target: { value: '3.0.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ orgId: 'org-1', name: 'Win L1' });
  });

  // On edit the route matches on (id, orgId) and 404s if they diverge, so the
  // baseline's own org wins over the header selection.
  it('sends the baseline own org when editing, not the selected org', async () => {
    render(<CisBaselineForm baseline={existing} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ id: 'baseline-1', orgId: 'org-other' });
  });

  // With no org in context, don't invent one — the API auto-resolves a
  // single-org partner, and that is the only case the tab lets through here.
  it('omits orgId when no org is in context', async () => {
    orgStoreState.currentOrgId = null;
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'Win L1' } });
    fireEvent.change(screen.getByLabelText(/benchmark version/i), { target: { value: '3.0.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).not.toHaveProperty('orgId');
  });
});

// Ownership axis (#2135): cis_baselines is now org XOR partner owned.
describe('CisBaselineForm ownership scope', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
    ownerScopeState.isPartnerScope = true;
    ownerScopeState.defaultOwnerScope = 'organization';
    fetchWithAuthMock.mockResolvedValue(okResponse());
  });

  // The server derives the partner from the caller's token and ignores orgId on
  // a partner-wide create, so sending one would misrepresent what we asked for.
  it('sends ownerScope partner and no orgId for an all-orgs create', async () => {
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fillRequiredFields();
    fireEvent.click(screen.getByTestId('cis-baseline-owner-partner'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ ownerScope: 'partner' });
    expect(submittedBody()).not.toHaveProperty('orgId');
  });

  // Regression guard for the multi-org 400 fix: adding the selector must not
  // cost the org-owned path its explicit org.
  it('still sends the selected org when the creator picks this-organization-only', async () => {
    ownerScopeState.defaultOwnerScope = 'partner';
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fillRequiredFields();
    fireEvent.click(screen.getByTestId('cis-baseline-owner-org'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ ownerScope: 'organization', orgId: 'org-1' });
  });

  // Ownership is immutable server-side; offering a control that silently does
  // nothing is worse than offering none.
  it('hides the selector when editing and never sends ownerScope on an update', async () => {
    render(<CisBaselineForm baseline={existing} onClose={vi.fn()} onSaved={vi.fn()} />);

    expect(screen.queryByTestId('cis-baseline-owner')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).not.toHaveProperty('ownerScope');
  });

  // A partner-wide row has no org at all. Falling back to the header selection
  // would claim an ownership the row does not have.
  it('omits orgId when editing a partner-wide baseline', async () => {
    render(<CisBaselineForm baseline={partnerWide} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ id: 'baseline-2' });
    expect(submittedBody()).not.toHaveProperty('orgId');
  });

  // Without the capability the partner option is not merely rejected server-
  // side, it is never offered — and the wire shape stays exactly as it was.
  it('hides the selector without the partner-wide capability', async () => {
    ownerScopeState.isPartnerScope = false;
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    expect(screen.queryByTestId('cis-baseline-owner')).not.toBeInTheDocument();

    fillRequiredFields();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(submittedBody()).toMatchObject({ orgId: 'org-1' });
    expect(submittedBody()).not.toHaveProperty('ownerScope');
  });

  // Fleet view has no org to own the baseline, and the API only auto-resolves
  // one for a single-org partner — so the org-owned branch is a dead end there.
  it('blocks an org-owned create with no org in a multi-org fleet view', () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
    ownerScopeState.defaultOwnerScope = 'partner';
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    fireEvent.click(screen.getByTestId('cis-baseline-owner-org'));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});

// F4: the save replaces the whole baseline, so what the form does not show has to travel back.
describe('CisBaselineForm keeps what it does not show', () => {
  const NEXT = '2099-01-05T08:00:00.000Z';
  const viaApi: Baseline = {
    ...existing,
    customExclusions: ['1.1.1', '2.3.4'],
    scanSchedule: { enabled: true, intervalHours: 48, nextScanAt: NEXT }
  };
  const save = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    return submittedBody();
  };

  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    ownerScopeState.isPartnerScope = false;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(okResponse());
  });

  it('shows the excluded checks and sends them back', async () => {
    render(<CisBaselineForm baseline={viaApi} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('cis-baseline-exclusions')).toHaveTextContent('1.1.1');
    expect(screen.getByTestId('cis-baseline-exclusions')).toHaveTextContent('2.3.4');
    expect((await save()).customExclusions).toEqual(['1.1.1', '2.3.4']);
  });

  it('keeps the time of the next scan when the schedule is not changed', async () => {
    render(<CisBaselineForm baseline={viaApi} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Renamed' } });
    expect((await save()).scanSchedule).toEqual({ enabled: true, intervalHours: 48, nextScanAt: NEXT });
  });

  it('lets the server work out the next scan for another interval', async () => {
    render(<CisBaselineForm baseline={viaApi} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Hours between scans'), { target: { value: '12' } });
    expect((await save()).scanSchedule).toEqual({ enabled: true, intervalHours: 12 });
  });

  describe('with a scan that is overdue', () => {
    const DUE = '2026-01-01T00:00:00.000Z';
    const overdue: Baseline = { ...viaApi, scanSchedule: { enabled: true, intervalHours: 48, nextScanAt: DUE } };
    /** The server's list with this baseline as it is stored now; a save is accepted. */
    const storedNow = (list: () => Response) => fetchWithAuthMock.mockImplementation(async (_url, init) => (init?.method === 'POST' ? okResponse() : list()));
    const list = (scanSchedule: Baseline['scanSchedule']) => () =>
      ({ ok: true, status: 200, json: async () => ({ data: [{ ...overdue, scanSchedule }], pagination: { total: 1 } }) }) as unknown as Response;
    const posts = () => fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)));
    const saveOverdue = async () => {
      render(<CisBaselineForm baseline={overdue} onClose={vi.fn()} onSaved={vi.fn()} />);
      fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    };

    it('keeps it due', async () => {
      storedNow(list(overdue.scanSchedule));
      await saveOverdue();
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(posts()[0].scanSchedule).toEqual({ enabled: true, intervalHours: 48, nextScanAt: DUE });
    });

    it('asks for no second scan when it ran while the form was open', async () => {
      storedNow(list({ enabled: true, intervalHours: 48, nextScanAt: NEXT }));
      await saveOverdue();
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(posts()[0].scanSchedule).toEqual({ enabled: true, intervalHours: 48, nextScanAt: NEXT });
    });

    it('saves nothing when it cannot be read whether it ran, and keeps what was typed', async () => {
      storedNow(() => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response);
      await saveOverdue();
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(posts()).toEqual([]);
      expect(screen.getByLabelText(/^name/i)).toHaveValue('Renamed');
    });
  });

  it.each([
    ['no schedule', null],
    ['a schedule that does not say whether it is on', { intervalHours: 24 }],
  ])('shows %s as on, as the server runs it', async (_name, scanSchedule) => {
    render(<CisBaselineForm baseline={{ ...viaApi, scanSchedule }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('Enable scheduled scans')).toBeChecked();
    expect((await save()).scanSchedule).toEqual({ enabled: true, intervalHours: 24 });
  });

  it('starts a new baseline without a schedule', () => {
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('Enable scheduled scans')).not.toBeChecked();
  });

  it('tells the page about typed text, so that another tab or Back asks first', () => {
    const register = vi.fn();
    render(<UnsavedFormsContext.Provider value={register}><CisBaselineForm baseline={viaApi} onClose={vi.fn()} onSaved={vi.fn()} /></UnsavedFormsContext.Provider>);
    expect(register).toHaveBeenLastCalledWith(expect.any(String), false);
    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Renamed' } });
    expect(register).toHaveBeenLastCalledWith(expect.any(String), true);
  });

  it('keeps the interval of a schedule that is off', async () => {
    render(<CisBaselineForm baseline={{ ...viaApi, scanSchedule: { enabled: false, intervalHours: 48, nextScanAt: null } }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect((await save()).scanSchedule).toEqual({ enabled: false, intervalHours: 48 });
  });

  it('sends no exclusions for a new baseline', async () => {
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    fillRequiredFields();
    expect(await save()).not.toHaveProperty('customExclusions');
  });
});

describe('CisBaselineForm as a drawer', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(okResponse());
  });

  it('is a dialog named by its title, and Escape closes it when nothing was typed', () => {
    const onClose = vi.fn();
    render(<CisBaselineForm baseline={existing} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Edit Baseline' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before typed text is thrown away', () => {
    const onClose = vi.fn();
    render(<CisBaselineForm baseline={existing} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Half typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open with the typed text when the save is refused', async () => {
    fetchWithAuthMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: 'Not allowed here' }) } as unknown as Response);
    const onClose = vi.fn();
    render(<CisBaselineForm baseline={existing} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Half typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Not allowed here')).toBeInTheDocument();
    expect(screen.getByLabelText(/^name/i)).toHaveValue('Half typed');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('CisBaselineForm while it saves', () => {
  it('takes no text that the save would lose, and takes it again after a refusal', async () => {
    let reply: (response: Response) => void = () => {};
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
    render(<CisBaselineForm baseline={existing} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const fields = () => [...screen.getAllByRole('textbox'), ...screen.getAllByRole('combobox'), ...screen.getAllByRole('checkbox')];
    await waitFor(() => fields().forEach((field) => expect(field).toBeDisabled()));
    reply({ ok: false, status: 403, json: async () => ({ error: 'Not allowed here' }) } as unknown as Response);
    await screen.findByText('Not allowed here');
    fields().forEach((field) => expect(field).toBeEnabled());
  });
});

describe('CisBaselineForm for a user who may not write for all organizations', () => {
  it('offers no baseline for all organizations, whatever the scope of the user is', () => {
    ownerScopeState.isPartnerScope = true;
    ownerScopeState.defaultOwnerScope = 'partner';
    user.canManagePartnerWide = false;
    render(<CisBaselineForm baseline={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('cis-baseline-owner-partner')).toBeNull();
    delete user.canManagePartnerWide;
  });
});
