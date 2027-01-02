import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// Mutable state the mocked hooks/store read from, mirroring
// CustomFieldsPage.ownerScope.test.tsx (#2135 step 6) so each test can vary
// the partner-scope / capability combination this page sees.
const state = vi.hoisted(() => ({
  canManagePartnerWide: undefined as boolean | undefined,
  isPartnerScope: true,
  defaultOwnerScope: 'organization' as 'organization' | 'partner',
  currentOrgId: 'org-1' as string | null,
  permissions: ['contracts:read', 'contracts:write'],
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { canManagePartnerWide?: boolean } }) => unknown) =>
      selector({ user: { canManagePartnerWide: state.canManagePartnerWide } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: state.isPartnerScope,
    defaultOwnerScope: state.defaultOwnerScope,
  }),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) =>
    selector({ currentOrgId: state.currentOrgId }),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => state.permissions.includes(`${resource}:${action}`) }),
}));

import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import DeliverableTemplatesPage from './DeliverableTemplatesPage';
import { asksBeforeLeaving } from './unsavedFormsFixture';
import type { TemplateItem, TemplateSet } from '../../lib/api/deliverableTemplates';
import type { ChecklistTemplate } from '../../lib/api/ticketChecklistTemplates';
import { MANAGED_EVIDENCE_REPORT_TYPES } from '@breeze/shared';

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function setFrom(overrides: Partial<TemplateSet> = {}): TemplateSet {
  return {
    id: 'set-1',
    orgId: 'org-1',
    partnerId: null,
    ownerScope: 'organization',
    name: 'Best plan',
    description: null,
    items: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

const PARTNER_WIDE_SET = setFrom({
  id: 'set-partner',
  orgId: null,
  partnerId: 'partner-1',
  ownerScope: 'partner',
  name: 'Gold tier',
});

function checklistTemplateFrom(overrides: Partial<ChecklistTemplate> = {}): ChecklistTemplate {
  return {
    id: 'ctpl-1',
    orgId: 'org-1',
    partnerId: 'partner-1',
    ownerScope: 'organization',
    name: 'Org onboarding',
    description: null,
    instructions: null,
    isActive: true,
    items: [],
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

const ORG_CHECKLIST_TEMPLATE = checklistTemplateFrom();
const PARTNER_WIDE_CHECKLIST_TEMPLATE = checklistTemplateFrom({
  id: 'ctpl-partner',
  orgId: null,
  ownerScope: 'partner',
  name: 'Partner-wide checklist',
});

beforeEach(() => {
  vi.clearAllMocks();
  state.canManagePartnerWide = undefined;
  state.isPartnerScope = true;
  state.defaultOwnerScope = 'organization';
  state.currentOrgId = 'org-1';
  state.permissions = ['contracts:read', 'contracts:write'];
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    const method = opts?.method ?? 'GET';
    if (String(url).startsWith('/deliverable-templates') && method === 'GET') {
      return jsonResponse({ data: [PARTNER_WIDE_SET, setFrom()] });
    }
    if (String(url).startsWith('/ticket-checklist-templates') && method === 'GET') {
      return jsonResponse({ data: [ORG_CHECKLIST_TEMPLATE, PARTNER_WIDE_CHECKLIST_TEMPLATE] });
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  });
});

describe('DeliverableTemplatesPage', () => {
  it('empty state gives a next-step sentence, not just a bare noun phrase (matches sibling Settings pages)', async () => {
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      const method = opts?.method ?? 'GET';
      if (String(url).startsWith('/deliverable-templates') && method === 'GET') {
        return jsonResponse({ data: [] });
      }
      if (String(url).startsWith('/ticket-checklist-templates') && method === 'GET') {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    render(<DeliverableTemplatesPage />);
    const empty = await screen.findByText(/^No template sets/i);
    // Bare "No template sets yet." with no second sentence is the paper cut —
    // the create button (New template set) is right above it, so the copy
    // should point at it rather than leaving a dead end.
    expect(empty.textContent?.trim().split('. ').length).toBeGreaterThan(1);
  });

  it('renders the All organizations badge for a partner-wide set and not for an org-owned one', async () => {
    render(<DeliverableTemplatesPage />);
    const badges = await screen.findAllByTestId('deliverable-template-all-orgs-badge');
    expect(badges).toHaveLength(1);
    const partnerSetCard = screen.getByTestId('deliverable-template-set-set-partner');
    expect(partnerSetCard.textContent).toContain('Gold tier');
    const orgSetCard = screen.getByTestId('deliverable-template-set-set-1');
    expect(orgSetCard.querySelector('[data-testid="deliverable-template-all-orgs-badge"]')).toBeNull();
  });

  it('shows the ownerScope selector only on create, and only for a partner admin', async () => {
    state.canManagePartnerWide = true;
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-set-set-1');
    expect(screen.queryByTestId('deliverable-template-owner')).toBeNull();

    fireEvent.click(screen.getByTestId('deliverable-template-add'));
    expect(screen.getByTestId('deliverable-template-owner')).toBeInTheDocument();
    expect(screen.getByTestId('deliverable-template-owner-partner')).toBeInTheDocument();
    expect(screen.getByTestId('deliverable-template-owner-org')).toBeInTheDocument();

    // Not shown when editing an existing set.
    fireEvent.click(screen.getByTestId('deliverable-template-add'), { bubbles: true });
    fireEvent.click(screen.getAllByTestId('deliverable-template-edit')[0]!);
    expect(screen.queryByTestId('deliverable-template-owner')).toBeNull();
  });

  it('hides the selector for a partner tech whose canManagePartnerWide is false', async () => {
    state.canManagePartnerWide = false;
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-set-set-1');
    fireEvent.click(screen.getByTestId('deliverable-template-add'));
    expect(screen.queryByTestId('deliverable-template-owner')).toBeNull();
  });

  it('POSTs ownerScope partner when All organizations is selected', async () => {
    state.canManagePartnerWide = true;
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-set-set-1');

    fireEvent.click(screen.getByTestId('deliverable-template-add'));
    fireEvent.change(screen.getByTestId('deliverable-template-name'), { target: { value: 'Platinum tier' } });
    fireEvent.click(screen.getByTestId('deliverable-template-owner-partner'));
    fireEvent.click(screen.getByTestId('deliverable-template-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/deliverable-templates' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(String((call![1] as RequestInit).body));
      expect(body.ownerScope).toBe('partner');
      expect(body.orgId).toBeUndefined();
      expect(body.name).toBe('Platinum tier');
    });
  });

  it('POSTs ownerScope organization by default with a concrete org selected', async () => {
    state.canManagePartnerWide = true;
    state.currentOrgId = 'org-9';
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-set-set-1');

    fireEvent.click(screen.getByTestId('deliverable-template-add'));
    fireEvent.change(screen.getByTestId('deliverable-template-name'), { target: { value: 'Silver tier' } });
    fireEvent.click(screen.getByTestId('deliverable-template-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/deliverable-templates' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(String((call![1] as RequestInit).body));
      expect(body.ownerScope).toBe('organization');
      expect(body.orgId).toBe('org-9');
    });
  });

  it('hides edit and delete on a partner-wide set when canManagePartnerWide is false', async () => {
    state.canManagePartnerWide = false;
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-set-set-partner');
    const partnerCard = screen.getByTestId('deliverable-template-set-set-partner');
    expect(partnerCard.querySelector('[data-testid="deliverable-template-edit"]')).toBeNull();
    expect(partnerCard.querySelector('[data-testid="deliverable-template-delete"]')).toBeNull();
    // Org-owned set is still mutable by the same actor.
    const orgCard = screen.getByTestId('deliverable-template-set-set-1');
    expect(orgCard.querySelector('[data-testid="deliverable-template-edit"]')).not.toBeNull();
  });

  it('offers Retry when the sets cannot be read, and shows them after it', async () => {
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'boom' }, 500));
    render(<DeliverableTemplatesPage />);
    const retry = await screen.findByTestId('deliverable-templates-error-retry');
    fetchMock.mockImplementation(answers);
    fireEvent.click(retry);
    expect(await screen.findByTestId('deliverable-template-set-set-1')).toBeInTheDocument();
    expect(screen.queryByTestId('deliverable-templates-error')).toBeNull();
  });

  it('surfaces the 409 DUPLICATE_TEMPLATE_SET_NAME message from the response, not a generic error', async () => {
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-set-set-1');

    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ error: 'a set named this already exists', code: 'DUPLICATE_TEMPLATE_SET_NAME' }, 409),
    );

    fireEvent.click(screen.getByTestId('deliverable-template-add'));
    fireEvent.change(screen.getByTestId('deliverable-template-name'), { target: { value: 'Best plan' } });
    fireEvent.click(screen.getByTestId('deliverable-template-submit'));

    const error = await screen.findByTestId('deliverable-template-form-error');
    expect(error.textContent).toBe('A template set with this name already exists.');
  });

  it('adds and removes an item through runAction and shows the toast', async () => {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');

    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        data: {
          id: 'item-1',
          setId: 'set-1',
          name: 'Monthly report',
          description: null,
          cadence: 'monthly',
          leadDays: 7,
          graceDays: 14,
          artifactRequired: true,
          completionMode: 'on_ticket_resolve',
          sortOrder: 0,
        },
      }),
    );

    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);
    fireEvent.change(screen.getByTestId('deliverable-template-item-name'), { target: { value: 'Monthly report' } });
    fireEvent.click(screen.getByTestId('deliverable-template-item-submit'));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Deliverable saved' }));
    });
    await screen.findByTestId('deliverable-template-item-item-1');

    fetchMock.mockImplementationOnce(async () => jsonResponse({ data: null }));
    fireEvent.click(screen.getByTestId('deliverable-template-item-remove-item-1'));
    fireEvent.click(await screen.findByTestId('deliverable-template-item-remove-confirm'));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Deliverable removed' }));
    });
    expect(screen.queryByTestId('deliverable-template-item-item-1')).toBeNull();
  });

  // #5784 W02 shipped the first managed-evidence type, so the picker now has
  // options and the empty state is gone. The picker still defaults to None —
  // auto-evidence is opt-in, never inherited by an existing template item.
  // W03 and W04 registered further types (endpoint_management_review,
  // vulnerability_management); the assertion below reads the registry
  // directly so later waves need no edit here.
  it('renders the auto-evidence report type picker with one option per shipped managed-evidence type', async () => {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');

    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);

    const select = screen.getByTestId('deliverable-template-item-auto-evidence') as HTMLSelectElement;
    // None stays the default — auto-evidence is opt-in per item.
    expect(select.value).toBe('');
    expect(screen.queryByTestId('deliverable-template-item-auto-evidence-empty')).not.toBeInTheDocument();
    expect([...select.options].map((o) => o.value)).toEqual(
      ['', ...MANAGED_EVIDENCE_REPORT_TYPES],
    );
    // #11018 W2: "SLA", not the humanized "Ticket sla performance".
    expect([...select.options].find((o) => o.value === 'ticket_sla_performance')?.text).toBe('SLA performance');
  });

  it('sends autoEvidenceReportType: null on item create when None is selected', async () => {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');

    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        data: {
          id: 'item-2',
          setId: 'set-1',
          name: 'Quarterly review',
          description: null,
          cadence: 'quarterly',
          leadDays: 7,
          graceDays: 14,
          artifactRequired: true,
          completionMode: 'on_ticket_resolve',
          sortOrder: 0,
          autoEvidenceReportType: null,
        },
      }),
    );

    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);
    fireEvent.change(screen.getByTestId('deliverable-template-item-name'), { target: { value: 'Quarterly review' } });
    fireEvent.click(screen.getByTestId('deliverable-template-item-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, opts]) =>
          String(url) === '/deliverable-templates/set-1/items' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(String((call![1] as RequestInit).body));
      expect(body).toEqual(expect.objectContaining({ autoEvidenceReportType: null }));
    });
  });
});

describe('DeliverableTemplatesPage item checklist fields (#5808 W03)', () => {
  it('shows the instructions hint and a checklist-template picker on the item form', async () => {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');
    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);

    expect(screen.getByTestId('deliverable-template-item-instructions')).toBeInTheDocument();
    expect(screen.getByTestId('deliverable-template-item-checklist-template')).toBeInTheDocument();
  });

  it('lists both the org-owned and partner-wide checklist templates for an org-owned set', async () => {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');
    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);

    const select = (await screen.findByTestId('deliverable-template-item-checklist-template')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3)); // None + org-owned + partner-wide
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toContain('Org onboarding');
    expect(labels.some((l) => l?.includes('Partner-wide checklist') && l?.includes('All organizations'))).toBe(true);
  });

  it('lists ONLY partner-wide checklist templates for a partner-wide set — an org-owned one would 404', async () => {
    render(<DeliverableTemplatesPage />);
    const partnerCard = await screen.findByTestId('deliverable-template-set-set-partner');
    fireEvent.click(partnerCard.querySelector('[data-testid="deliverable-template-item-add"]')!);

    const select = (await screen.findByTestId('deliverable-template-item-checklist-template')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(2)); // None + partner-wide only
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels.some((l) => l?.includes('Org onboarding'))).toBe(false);
    expect(labels.some((l) => l?.includes('Partner-wide checklist'))).toBe(true);
  });

  it('threads instructions and checklistTemplateId into the item submit payload', async () => {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');
    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);

    fireEvent.change(screen.getByTestId('deliverable-template-item-name'), { target: { value: 'X' } });
    fireEvent.change(screen.getByTestId('deliverable-template-item-instructions'), { target: { value: 'Do X' } });
    const select = (await screen.findByTestId('deliverable-template-item-checklist-template')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    fireEvent.change(select, { target: { value: 'ctpl-1' } });

    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        data: {
          id: 'item-2',
          setId: 'set-1',
          name: 'X',
          description: null,
          cadence: 'monthly',
          leadDays: 7,
          graceDays: 14,
          artifactRequired: true,
          completionMode: 'on_ticket_resolve',
          instructions: 'Do X',
          checklistTemplateId: 'ctpl-1',
          sortOrder: 0,
        },
      }),
    );
    fireEvent.click(screen.getByTestId('deliverable-template-item-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/deliverable-templates/set-1/items' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse(String((call![1] as RequestInit).body));
      expect(body.instructions).toBe('Do X');
      expect(body.checklistTemplateId).toBe('ctpl-1');
    });
  });
});

describe('DeliverableTemplatesPage item portal visibility (#9315)', () => {
  const itemResponse = (overrides: Record<string, unknown>) =>
    jsonResponse({
      data: {
        id: 'item-2', setId: 'set-1', name: 'X', description: null, cadence: 'monthly',
        leadDays: 7, graceDays: 14, artifactRequired: true, completionMode: 'on_ticket_resolve',
        instructions: null, checklistTemplateId: null, sortOrder: 0, autoEvidenceReportType: null,
        portalVisible: true, ...overrides,
      },
    });

  async function openAddItem() {
    render(<DeliverableTemplatesPage />);
    const orgCard = await screen.findByTestId('deliverable-template-set-set-1');
    fireEvent.click(orgCard.querySelector('[data-testid="deliverable-template-item-add"]')!);
  }
  const portal = () => screen.getByTestId('deliverable-template-item-portal-visible') as HTMLInputElement;
  const cadence = () => screen.getByTestId('deliverable-template-item-cadence');
  const postedBody = () => {
    const call = fetchMock.mock.calls.find(
      ([url, opts]) => url === '/deliverable-templates/set-1/items' && (opts as RequestInit | undefined)?.method === 'POST',
    );
    return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
  };

  it('exposes test ids on lead/grace days, completion mode and artifact required (#9665)', async () => {
    await openAddItem();
    for (const id of ['lead-days', 'grace-days', 'completion-mode', 'artifact-required']) {
      expect(screen.getByTestId(`deliverable-template-item-${id}`)).toBeInTheDocument();
    }
  });

  it('defaults the toggle by cadence until the user touches it', async () => {
    await openAddItem();
    expect(portal().checked).toBe(true);
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    expect(portal().checked).toBe(false);
    fireEvent.change(cadence(), { target: { value: 'annual' } });
    expect(portal().checked).toBe(true);
    fireEvent.click(portal()); // deliberate: hide a recurring item
    fireEvent.change(cadence(), { target: { value: 'monthly' } });
    expect(portal().checked).toBe(false);
  });

  it('sends portalVisible:false for an untouched one-time item', async () => {
    await openAddItem();
    fireEvent.change(screen.getByTestId('deliverable-template-item-name'), { target: { value: 'Billing configured' } });
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    fetchMock.mockImplementationOnce(async () => itemResponse({ name: 'Billing configured', cadence: 'one_time', portalVisible: false }));
    fireEvent.click(screen.getByTestId('deliverable-template-item-submit'));
    await waitFor(() => expect(postedBody()).toEqual(expect.objectContaining({ cadence: 'one_time', portalVisible: false })));
  });

  // #9960: the set's item list says which items the customer will see, so an
  // admin does not have to open every item (or apply the set) to find out.
  it('badges each item in the set list as shown in or hidden from the portal', async () => {
    const item = (id: string, name: string, cadence: 'monthly' | 'one_time', portalVisible: boolean) => ({
      id, setId: 'set-1', name, description: null, cadence,
      leadDays: 7, graceDays: 14, artifactRequired: true, completionMode: 'on_ticket_resolve' as const,
      instructions: null, checklistTemplateId: null, sortOrder: 0, autoEvidenceReportType: null, portalVisible,
    });
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      const method = opts?.method ?? 'GET';
      if (String(url).startsWith('/deliverable-templates') && method === 'GET') {
        return jsonResponse({
          data: [setFrom({ items: [item('item-a', 'Monthly report', 'monthly', true), item('item-b', 'Kickoff', 'one_time', false)] })],
        });
      }
      if (String(url).startsWith('/ticket-checklist-templates') && method === 'GET') return jsonResponse({ data: [] });
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    render(<DeliverableTemplatesPage />);
    expect(await screen.findByTestId('deliverable-template-item-portal-item-a')).toHaveTextContent('Shown in portal');
    expect(screen.getByTestId('deliverable-template-item-portal-item-b')).toHaveTextContent('Hidden from portal');
  });

  it('editing an existing item keeps its stored value through a cadence change and PATCHes it', async () => {
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      const method = opts?.method ?? 'GET';
      if (String(url).startsWith('/deliverable-templates') && method === 'GET') {
        return jsonResponse({
          data: [setFrom({
            items: [{
              id: 'item-1', setId: 'set-1', name: 'Kickoff call', description: null, cadence: 'one_time',
              leadDays: 7, graceDays: 14, artifactRequired: true, completionMode: 'on_ticket_resolve',
              instructions: null, checklistTemplateId: null, sortOrder: 0, autoEvidenceReportType: null,
              portalVisible: true,
            }],
          })],
        });
      }
      if (String(url).startsWith('/ticket-checklist-templates') && method === 'GET') return jsonResponse({ data: [] });
      if (String(url) === '/deliverable-templates/set-1/items/item-1' && method === 'PATCH') {
        return itemResponse({ id: 'item-1', name: 'Kickoff call', cadence: 'quarterly', portalVisible: true });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    render(<DeliverableTemplatesPage />);
    fireEvent.click(await screen.findByTestId('deliverable-template-item-edit-item-1'));
    expect(portal().checked).toBe(true);
    // The stored value is a deliberate choice: switching cadence must not
    // re-derive it (a one_time -> recurring -> one_time round trip would
    // otherwise silently hide a visible item on save).
    fireEvent.change(cadence(), { target: { value: 'quarterly' } });
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    expect(portal().checked).toBe(true);
    fireEvent.click(screen.getByTestId('deliverable-template-item-submit'));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/deliverable-templates/set-1/items/item-1' && (opts as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual(expect.objectContaining({ portalVisible: true }));
    });
  });
});

describe('DeliverableTemplatesPage — what it asks, refuses and keeps', () => {
  const ITEM: TemplateItem = {
    id: 'item-1', setId: 'set-1', name: 'Monthly report', description: null, cadence: 'monthly', leadDays: 3, graceDays: 5,
    artifactRequired: true, completionMode: 'on_ticket_resolve', sortOrder: 0, autoEvidenceReportType: null,
    instructions: null, checklistTemplateId: null, portalVisible: true,
  } as TemplateItem;
  const OTHER = { ...ITEM, id: 'item-2', name: 'Yearly review' };

  const writes = () => fetchMock.mock.calls.filter(([, opts]) => ((opts as RequestInit | undefined)?.method ?? 'GET') !== 'GET');
  const open = async () => {
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      const method = opts?.method ?? 'GET';
      if (method !== 'GET') return jsonResponse({ data: { ...ITEM, ...JSON.parse(String(opts?.body ?? '{}')) } });
      return jsonResponse({ data: String(url).startsWith('/deliverable-templates')
        ? [setFrom({ ...PARTNER_WIDE_SET, items: [{ ...ITEM, id: 'item-p', setId: 'set-partner' }] }), setFrom({ items: [ITEM, OTHER] })]
        : [] });
    });
    render(<DeliverableTemplatesPage />);
    await screen.findByTestId('deliverable-template-item-item-1');
  };
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

  it.each([
    ['deliverable-template-item-lead-days', ''],
    ['deliverable-template-item-grace-days', ''],
    ['deliverable-template-item-lead-days', '366'],
    ['deliverable-template-item-grace-days', '-1'],
    ['deliverable-template-item-lead-days', '2.5'],
  ])('refuses %s = "%s" at the field and sends nothing', async (field, value) => {
    await open();
    fireEvent.click(screen.getByTestId('deliverable-template-item-edit-item-1'));
    type(field, value);
    fireEvent.submit(screen.getByTestId('deliverable-template-item-form'));
    expect(await screen.findByText('Enter a whole number of days from 0 to 365.')).toBeInTheDocument();
    expect(screen.getByTestId(field)).toHaveAccessibleDescription('Enter a whole number of days from 0 to 365.');
    expect(screen.getByTestId(field)).toHaveFocus();
    expect(writes()).toHaveLength(0);

    type(field, '0');
    expect(screen.queryByText('Enter a whole number of days from 0 to 365.')).toBeNull();
    fireEvent.submit(screen.getByTestId('deliverable-template-item-form'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const body = JSON.parse(String((writes()[0]![1] as RequestInit).body));
    expect(field.includes('lead') ? body.leadDays : body.graceDays).toBe(0);
  });

  it('asks before a deliverable is removed, and removes the one it named', async () => {
    await open();
    fireEvent.click(screen.getByTestId('deliverable-template-item-remove-item-1'));
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Monthly report');
    expect(question).toHaveTextContent('Best plan');
    expect(writes()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('deliverable-template-item-remove-confirm'));
    await waitFor(() => expect(screen.queryByTestId('deliverable-template-item-item-1')).toBeNull());
    expect(writes().map(([url]) => String(url))).toEqual(['/deliverable-templates/set-1/items/item-1']);
    expect(screen.getByTestId('deliverable-template-item-item-2')).toBeInTheDocument();
  });

  it('names the set in the question before a set is deleted', async () => {
    await open();
    fireEvent.click(within(screen.getByTestId('deliverable-template-set-set-1')).getByTestId('deliverable-template-delete'));
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Best plan');
    expect(question).toHaveTextContent('2 deliverables');
    fireEvent.click(screen.getByTestId('deliverable-template-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId('deliverable-template-set-set-1')).toBeNull());
  });

  it('calls the evidence switch what the deliverable itself calls it', async () => {
    await open();
    fireEvent.click(screen.getByTestId('deliverable-template-item-edit-item-1'));
    expect(screen.getByRole('checkbox', { name: 'Evidence required before marking delivered' })).toBeChecked();
  });

  it('keeps a half-written deliverable when another one is opened, until the person agrees', async () => {
    await open();
    fireEvent.click(screen.getByTestId('deliverable-template-item-edit-item-1'));
    expect(asksBeforeLeaving()).toBe(false);
    type('deliverable-template-item-name', 'Weekly report');
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.click(screen.getByTestId('deliverable-template-item-edit-item-2'));
    expect(screen.getByTestId('deliverable-template-item-name')).toHaveValue('Weekly report');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(screen.getByTestId('deliverable-template-item-name')).toHaveValue('Yearly review');
  });

  it('asks before Escape drops the text of a new set', async () => {
    await open();
    fireEvent.click(screen.getByTestId('deliverable-template-add'));
    type('deliverable-template-name', 'Silver tier');
    fireEvent.keyDown(screen.getByTestId('deliverable-template-name'), { key: 'Escape' });
    expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('deliverable-template-name')).toHaveValue('Silver tier');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('deliverable-template-name')).toBeNull());
  });

  it('offers no change of the deliverables in a set the person cannot change', async () => {
    state.canManagePartnerWide = false;
    await open();
    const partnerCard = within(screen.getByTestId('deliverable-template-set-set-partner'));
    expect(partnerCard.queryByTestId('deliverable-template-item-edit-item-p')).toBeNull();
    expect(partnerCard.queryByTestId('deliverable-template-item-remove-item-p')).toBeNull();
    expect(partnerCard.queryByTestId('deliverable-template-item-add')).toBeNull();
    expect(screen.getByTestId('deliverable-template-item-edit-item-1')).toBeInTheDocument();
  });

  it('offers no change at all with contracts:read alone', async () => {
    state.permissions = ['contracts:read'];
    await open();
    expect(screen.queryByTestId('deliverable-template-add')).toBeNull();
    expect(screen.queryByTestId('deliverable-template-edit')).toBeNull();
    expect(screen.queryByTestId('deliverable-template-item-edit-item-1')).toBeNull();
    expect(screen.queryByTestId('deliverable-template-item-add')).toBeNull();
  });
});
