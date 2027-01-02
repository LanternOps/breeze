import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MANAGED_EVIDENCE_REPORT_TYPES } from '@breeze/shared';
import DeliverableForm from './DeliverableForm';
import type { Deliverable } from '../../lib/api/serviceDeliverables';
import type { ChecklistTemplate } from '../../lib/api/ticketChecklistTemplates';
import { showToast } from '../shared/Toast';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const saved: Deliverable = {
  id: 'd-new',
  orgId: 'org-1',
  contractId: 'ct-1',
  name: 'Monthly report',
  description: null,
  cadence: 'monthly',
  anchorDueDate: '2026-01-05',
  effectiveFrom: '2026-01-01',
  effectiveUntil: null,
  leadDays: 7,
  graceDays: 14,
  artifactRequired: true,
  completionMode: 'on_ticket_resolve',
  autoEvidenceReportId: null,
  ownerUserId: null,
  ticketCategoryId: null,
  instructions: null,
  checklistTemplateId: null,
  portalVisible: true,
  active: true,
  sortOrder: 0,
  createdBy: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  contractName: 'Acme MSA',
  nextDue: '2026-10-05',
  lastDelivered: null,
  openCount: 0,
  status: 'on_track',
};

const OPTIONS = [{ id: 'ct-1', name: 'Acme MSA' }];

const jsonResp = (status: number, payload: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const isTemplatesGet = (path: string, init?: RequestInit) =>
  path.startsWith('/ticket-checklist-templates') && (init?.method ?? 'GET') === 'GET';

// The form loads the checklist-template picker on mount regardless of which
// test is exercising the contract picker, so every fetcher used below answers
// that GET with an empty list unless a test overrides it.
function makeFetcher() {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (isTemplatesGet(path, init)) return jsonResp(200, { data: [] });
    return jsonResp(201, { data: saved });
  });
}

beforeEach(() => vi.clearAllMocks());

describe('DeliverableForm contract picker', () => {
  it('always offers the picker (with the no-contract option) when no contract is pinned, even with no options', () => {
    render(<DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractOptions={[]} onSaved={vi.fn()} onCancel={vi.fn()} />);
    const picker = screen.getByTestId('deliverable-form-contract') as HTMLSelectElement;
    expect(picker).toBeEnabled();
    expect(Array.from(picker.options).map((o) => o.textContent)).toEqual(['Not tied to a contract']);
  });

  it('hides the picker when the contract is pinned', () => {
    render(<DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByTestId('deliverable-form-contract')).toBeNull();
  });

  it('disables the picker while contracts are loading', () => {
    render(
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractOptions={[]} contractsState="loading" onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(screen.getByTestId('deliverable-form-contract')).toBeDisabled();
    expect(screen.queryByTestId('deliverable-form-contracts-error')).toBeNull();
  });

  it('shows the inline error and refuses to save when the contracts load failed', () => {
    const fetcher = makeFetcher();
    render(
      <DeliverableForm fetcher={fetcher} orgId="org-1" contractOptions={[]} contractsState="failed" onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(screen.getByTestId('deliverable-form-contracts-error').textContent).toContain('Could not load');
    expect(screen.getByTestId('deliverable-form-contract')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    expect(screen.getByTestId('deliverable-form-save')).toBeDisabled();
    fireEvent.submit(screen.getByTestId('deliverable-form'));
    expect(fetcher.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('says that the choice is cut, and where to file it under another contract', () => {
    const form = (contractsTotal?: number) => (
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractOptions={OPTIONS} contractsTotal={contractsTotal} onSaved={vi.fn()} onCancel={vi.fn()} />
    );
    const { rerender } = render(form(134));
    const note = screen.getByTestId('deliverable-form-contracts-cut');
    expect(note).toHaveTextContent("Showing 1 of 134 contracts. For another one, add the deliverable on that contract's page.");
    expect(screen.getByTestId('deliverable-form-contract')).toHaveAccessibleDescription(note.textContent!);
    rerender(form(1));
    expect(screen.queryByTestId('deliverable-form-contracts-cut')).toBeNull();
    rerender(form());
    expect(screen.queryByTestId('deliverable-form-contracts-cut')).toBeNull();
  });

  it('POSTs the chosen contract id once the options are loaded', async () => {
    const fetcher = makeFetcher();
    const onSaved = vi.fn();
    render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractOptions={OPTIONS} onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    fireEvent.change(screen.getByTestId('deliverable-form-contract'), { target: { value: 'ct-1' } });
    expect(screen.getByTestId('deliverable-form-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('deliverable-form-save'));

    await waitFor(() => {
      const postCalls = fetcher.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
      expect(postCalls).toHaveLength(1);
    });
    const [path, init] = fetcher.mock.calls.find(
      ([, i]) => (i as RequestInit | undefined)?.method === 'POST',
    ) as unknown as [string, RequestInit];
    expect(path).toBe('/orgs/org-1/deliverables');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ name: 'Monthly report', contractId: 'ct-1' });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
  });
});

describe('DeliverableForm effectiveFrom default (#9308)', () => {
  const effectiveFromInput = (container: HTMLElement) => container.querySelector('input[id$="-from"]') as HTMLInputElement;

  it('defaults effectiveFrom to the pinned contract start date', () => {
    const { container } = render(
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractId="ct-1" contractStartDate="2026-03-01" onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(effectiveFromInput(container).value).toBe('2026-03-01');
  });

  it('follows the picked contract start until the user edits the field', () => {
    const { container } = render(
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractOptions={[{ id: 'ct-1', name: 'Acme MSA', startDate: '2026-03-01' }]} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId('deliverable-form-contract'), { target: { value: 'ct-1' } });
    expect(effectiveFromInput(container).value).toBe('2026-03-01');
    fireEvent.change(effectiveFromInput(container), { target: { value: '2026-04-01' } });
    fireEvent.change(screen.getByTestId('deliverable-form-contract'), { target: { value: '' } });
    expect(effectiveFromInput(container).value).toBe('2026-04-01');
  });
});

describe('DeliverableForm edit-mode contract move (#9302)', () => {
  const editing: Deliverable = { ...saved, id: 'd-1', contractId: 'ct-1' };
  const MOVE_OPTIONS = [{ id: 'ct-1', name: 'Acme MSA' }, { id: 'ct-2', name: 'Acme Onboarding' }];

  it('shows the picker preselected to the current contract even when a contract is pinned', () => {
    render(
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractId="ct-1" contractOptions={MOVE_OPTIONS}
        initial={editing} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    const picker = screen.getByTestId('deliverable-form-contract') as HTMLSelectElement;
    expect(picker.value).toBe('ct-1');
    expect(Array.from(picker.options).map((o) => o.value)).toEqual(['', 'ct-1', 'ct-2']);
  });

  it('keeps the current contract selectable when it is missing from the options', () => {
    render(
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractOptions={[]} initial={editing}
        onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    const picker = screen.getByTestId('deliverable-form-contract') as HTMLSelectElement;
    expect(picker.value).toBe('ct-1');
    expect(picker.options[picker.selectedIndex].textContent).toBe('Acme MSA');
  });

  it('PATCHes null when "No contract" is chosen', async () => {
    const fetcher = makeFetcher();
    render(
      <DeliverableForm fetcher={fetcher} orgId="org-1" contractOptions={MOVE_OPTIONS} initial={editing}
        onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId('deliverable-form-contract'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('deliverable-form-save'));
    await waitFor(() => expect(fetcher.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')).toBe(true));
    const [, init] = fetcher.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH') as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).contractId).toBeNull();
  });

  it('an untouched picker re-sends the current contract id (no silent move)', async () => {
    const fetcher = makeFetcher();
    render(
      <DeliverableForm fetcher={fetcher} orgId="org-1" contractOptions={MOVE_OPTIONS} initial={editing}
        onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('deliverable-form-save'));
    await waitFor(() => expect(fetcher.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')).toBe(true));
    const [, init] = fetcher.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH') as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).contractId).toBe('ct-1');
  });

  it('PATCHes the newly chosen contract id', async () => {
    const fetcher = makeFetcher();
    render(
      <DeliverableForm fetcher={fetcher} orgId="org-1" contractOptions={MOVE_OPTIONS} initial={editing}
        onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId('deliverable-form-contract'), { target: { value: 'ct-2' } });
    fireEvent.click(screen.getByTestId('deliverable-form-save'));
    await waitFor(() => expect(fetcher.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')).toBe(true));
    const [path, init] = fetcher.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH') as unknown as [string, RequestInit];
    expect(path).toBe('/orgs/org-1/deliverables/d-1');
    expect(JSON.parse(String(init.body))).toMatchObject({ contractId: 'ct-2' });
  });
});

describe('DeliverableForm auto-evidence report picker', () => {
  it('renders the evidence report picker bound to empty when None', () => {
    render(<DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractOptions={[]} onSaved={vi.fn()} onCancel={vi.fn()} />);
    const picker = screen.getByTestId('deliverable-auto-evidence-report') as HTMLSelectElement;
    expect(picker.value).toBe('');
  });

  const MANAGED = { id: 'r-sla', name: 'Service evidence — SLA performance', type: 'ticket_sla_performance', portalSelfService: true };
  const OWN = { id: 'r-own', name: 'My SLA report', type: 'ticket_sla_performance', portalSelfService: false };
  // The MSP-internal sibling must never be offered as customer evidence.
  const STAFF = { id: 'r-staff', name: 'Ticket SLA attainment', type: 'ticket_sla_attainment', portalSelfService: false };
  const TYPE_VALUES = MANAGED_EVIDENCE_REPORT_TYPES.map((type) => `type:${type}`);

  const withReports = (reports: unknown[] | 'failed') =>
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/reports')) {
        if (reports === 'failed') return jsonResp(500, {});
        const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
        return jsonResp(200, { data: reports.slice((page - 1) * 100, page * 100), pagination: { total: reports.length } });
      }
      if ((init?.method ?? 'GET') === 'GET') return jsonResp(200, { data: [] });
      return jsonResp(201, { data: saved });
    });
  const renderForm = (fetcher: ReturnType<typeof withReports>, initial?: Deliverable) =>
    render(<DeliverableForm fetcher={fetcher as never} orgId="org-1" contractOptions={OPTIONS} initial={initial} onSaved={vi.fn()} onCancel={vi.fn()} />);
  const evidencePicker = () => screen.getByTestId('deliverable-auto-evidence-report') as HTMLSelectElement;
  const save = async (fetcher: ReturnType<typeof withReports>) => {
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    fireEvent.submit(screen.getByTestId('deliverable-form'));
    const write = () => fetcher.mock.calls.find(([, init]) => ['POST', 'PATCH'].includes(init?.method ?? ''));
    await waitFor(() => expect(write()).toBeDefined());
    return JSON.parse(String(write()![1]!.body)) as Record<string, unknown>;
  };

  it('offers every managed report type to an organization that has no report yet, and sends the type', async () => {
    const fetcher = withReports([]);
    renderForm(fetcher);
    expect(evidencePicker()).toBeEnabled();
    expect([...evidencePicker().options].map((o) => o.value)).toEqual(['', ...TYPE_VALUES]);
    fireEvent.change(evidencePicker(), { target: { value: 'type:ticket_sla_performance' } });
    expect(await screen.findByTestId('deliverable-auto-evidence-target')).toHaveTextContent('It is created when you save.');
    const body = await save(fetcher);
    expect(body.autoEvidenceReportType).toBe('ticket_sla_performance');
    expect(body).not.toHaveProperty('autoEvidenceReportId');
  });

  it('names the definition a type resolves to, and offers the other reports the API accepts', async () => {
    const fetcher = withReports([MANAGED, OWN, STAFF]);
    renderForm(fetcher);
    await screen.findByRole('option', { name: 'My SLA report' });
    // The managed definition is its type, not a second entry.
    expect([...evidencePicker().options].map((o) => o.value)).toEqual(['', ...TYPE_VALUES, 'r-own']);
    fireEvent.change(evidencePicker(), { target: { value: 'type:ticket_sla_performance' } });
    expect(screen.getByTestId('deliverable-auto-evidence-target')).toHaveTextContent('Service evidence — SLA performance');
    fireEvent.change(evidencePicker(), { target: { value: 'r-own' } });
    expect(screen.queryByTestId('deliverable-auto-evidence-target')).toBeNull();
    const body = await save(fetcher);
    expect(body.autoEvidenceReportId).toBe('r-own');
    expect(body).not.toHaveProperty('autoEvidenceReportType');
  });

  it('shows a linked managed definition as its type and saves the same link', async () => {
    const fetcher = withReports([MANAGED]);
    renderForm(fetcher, { ...saved, autoEvidenceReportId: 'r-sla' });
    await waitFor(() => expect(evidencePicker().value).toBe('type:ticket_sla_performance'));
    const body = await save(fetcher);
    expect(body.autoEvidenceReportId).toBe('r-sla');
    expect(body).not.toHaveProperty('autoEvidenceReportType');
  });

  it('finds a report beyond the first page', async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ ...OWN, id: `r-${i}`, name: `Report ${i}` }));
    renderForm(withReports([...many, OWN]));
    expect(await screen.findByRole('option', { name: 'My SLA report' })).toBeInTheDocument();
  });

  it('keeps the types and the linked report when the reports cannot be loaded, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderForm(withReports('failed'), { ...saved, autoEvidenceReportId: 'r-linked' });
    expect(await screen.findByTestId('deliverable-auto-evidence-load-failed')).toBeInTheDocument();
    expect(evidencePicker().value).toBe('r-linked');
    fireEvent.change(evidencePicker(), { target: { value: 'type:ticket_sla_performance' } });
    // Unknown is not "none": no claim about whether a definition exists.
    expect(screen.queryByTestId('deliverable-auto-evidence-target')).toBeNull();
  });
});

describe('DeliverableForm checklist fields (#5808 W03)', () => {
  const templates: ChecklistTemplate[] = [
    {
      id: 'tpl-org',
      orgId: 'org-1',
      partnerId: 'partner-1',
      ownerScope: 'organization',
      name: 'Standard onboarding',
      description: null,
      instructions: null,
      isActive: true,
      items: [],
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'tpl-partner',
      orgId: null,
      partnerId: 'partner-1',
      ownerScope: 'partner',
      name: 'Gold tier',
      description: null,
      instructions: null,
      isActive: true,
      items: [],
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'tpl-inactive',
      orgId: 'org-1',
      partnerId: 'partner-1',
      ownerScope: 'organization',
      name: 'Retired procedure',
      description: null,
      instructions: null,
      isActive: false,
      items: [],
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];

  function makeFetcherWithTemplates(response: 'ok' | 'fail' = 'ok') {
    return vi.fn(async (path: string, init?: RequestInit) => {
      if (isTemplatesGet(path, init)) {
        return response === 'fail' ? jsonResp(500, { error: 'boom' }) : jsonResp(200, { data: templates });
      }
      return jsonResp(201, { data: saved });
    });
  }

  it('renders the internal-only hint for the instructions field', async () => {
    render(<DeliverableForm fetcher={makeFetcherWithTemplates()} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByTestId('deliverable-instructions-hint')).toHaveTextContent(/never shown to the customer/i);
  });

  it('lists only ACTIVE templates, marking partner-wide ones as All organizations', async () => {
    render(<DeliverableForm fetcher={makeFetcherWithTemplates()} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    const select = (await screen.findByTestId('deliverable-checklist-template')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3)); // None + 2 active templates
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toContain('Standard onboarding');
    expect(labels.some((l) => l?.includes('Gold tier') && l?.includes('All organizations'))).toBe(true);
    expect(labels.some((l) => l?.includes('Retired procedure'))).toBe(false);
  });

  it('submits both instructions and the chosen checklist template', async () => {
    const fetcher = makeFetcherWithTemplates();
    const onSaved = vi.fn();
    render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractId="ct-1" onSaved={onSaved} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    fireEvent.change(screen.getByLabelText('Internal instructions'), { target: { value: 'Check the backup logs first' } });
    const select = (await screen.findByTestId('deliverable-checklist-template')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    fireEvent.change(select, { target: { value: 'tpl-org' } });
    fireEvent.click(screen.getByTestId('deliverable-form-save'));

    await waitFor(() => {
      const postCall = fetcher.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
      expect(postCall).toBeTruthy();
      const body = JSON.parse(String((postCall![1] as RequestInit).body));
      expect(body.instructions).toBe('Check the backup logs first');
      expect(body.checklistTemplateId).toBe('tpl-org');
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('sends checklistTemplateId null when None is selected', async () => {
    const fetcher = makeFetcherWithTemplates();
    render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    fireEvent.click(screen.getByTestId('deliverable-form-save'));

    await waitFor(() => {
      const postCall = fetcher.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
      expect(postCall).toBeTruthy();
      const body = JSON.parse(String((postCall![1] as RequestInit).body));
      expect(body.checklistTemplateId).toBeNull();
    });
  });

  it('keeps working with only the None option when the template list fetch fails, without toasting', async () => {
    render(
      <DeliverableForm fetcher={makeFetcherWithTemplates('fail')} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const select = (await screen.findByTestId('deliverable-checklist-template')) as HTMLSelectElement;
      await waitFor(() => expect(select.options.length).toBe(1));
      expect(select.options[0]!.textContent).toBe('None');
      expect(showToast).not.toHaveBeenCalled();
      // ...but it must not be SILENT either. A failed fetch is not "this MSP
      // has no templates", and console.error is the only trace available (the
      // web app has no client-side Sentry). Same precedent as
      // TicketChecklistCard.tsx.
      await waitFor(() => expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('failed to load checklist templates'),
        expect.anything(),
      ));
    } finally { errSpy.mockRestore(); }
  });

  it('surfaces a 404 on submit through the existing runClientAction error path', async () => {
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      if (isTemplatesGet(path, init)) return jsonResp(200, { data: [] });
      return jsonResp(404, { error: 'Deliverable not found' });
    });
    render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    fireEvent.click(screen.getByTestId('deliverable-form-save'));

    expect(await screen.findByTestId('deliverable-form-error')).toHaveTextContent('Deliverable not found');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });
});

// #9315 — one-time deliverables are usually internal onboarding steps, so the
// portal default follows the cadence until the user makes a deliberate choice.
describe('DeliverableForm portal-visible default', () => {
  const portal = () => screen.getByTestId('deliverable-form-portal-visible') as HTMLInputElement;
  const cadence = () => screen.getByTestId('deliverable-form-cadence');

  it('starts on for the default recurring cadence and turns off when cadence becomes One-time', () => {
    render(<DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    expect(portal().checked).toBe(true);
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    expect(portal().checked).toBe(false);
    fireEvent.change(cadence(), { target: { value: 'quarterly' } });
    expect(portal().checked).toBe(true);
  });

  it('leaves the toggle alone once the user has touched it', () => {
    render(<DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(portal()); // user turns it off on a monthly item
    fireEvent.click(portal()); // ...and back on, deliberately
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    expect(portal().checked).toBe(true);
  });

  it('POSTs portalVisible:false for an untouched One-time deliverable', async () => {
    const fetcher = makeFetcher();
    render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractId="ct-1" onSaved={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Billing configured' } });
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    fireEvent.click(screen.getByTestId('deliverable-form-save'));
    await waitFor(() => {
      expect(fetcher.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(true);
    });
    const [, init] = fetcher.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'POST') as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ cadence: 'one_time', portalVisible: false });
  });

  it('edit mode keeps the stored value even if a cadence change event fires', () => {
    render(
      <DeliverableForm fetcher={makeFetcher()} orgId="org-1" contractId="ct-1" initial={{ ...saved, cadence: 'monthly', portalVisible: true }} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(portal().checked).toBe(true);
    // The select is disabled in edit mode, but the stored value must not hinge
    // on that alone: edit mode starts "touched".
    fireEvent.change(cadence(), { target: { value: 'one_time' } });
    expect(portal().checked).toBe(true);
  });
});
