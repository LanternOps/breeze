import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// Mutable state the mocked hooks/store read from, mirroring
// DeliverableTemplatesPage.test.tsx so each test can vary the partner-scope /
// capability combination this page sees.
const state = vi.hoisted(() => ({
  canManagePartnerWide: undefined as boolean | undefined,
  isPartnerScope: true,
  defaultOwnerScope: 'organization' as 'organization' | 'partner',
  currentOrgId: 'org-1' as string | null,
  permissions: [{ resource: '*', action: '*' }],
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { canManagePartnerWide?: boolean; permissions: typeof state.permissions } }) => unknown) =>
      selector({ user: { canManagePartnerWide: state.canManagePartnerWide, permissions: state.permissions } }),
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

import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import TicketChecklistTemplatesPage from './TicketChecklistTemplatesPage';
import type { ChecklistTemplate } from '../../lib/api/ticketChecklistTemplates';

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function templateFrom(overrides: Partial<ChecklistTemplate> = {}): ChecklistTemplate {
  return {
    id: 'tpl-org',
    orgId: 'org-1',
    partnerId: null,
    ownerScope: 'organization',
    name: 'Laptop refresh',
    description: null,
    instructions: null,
    isActive: true,
    items: [],
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

const PARTNER_WIDE = templateFrom({
  id: 'tpl-partner',
  orgId: null,
  partnerId: 'partner-1',
  ownerScope: 'partner',
  name: 'Device onboarding',
});

beforeEach(() => {
  vi.clearAllMocks();
  state.canManagePartnerWide = undefined;
  state.isPartnerScope = true;
  state.defaultOwnerScope = 'organization';
  state.currentOrgId = 'org-1';
  state.permissions = [{ resource: '*', action: '*' }];
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    const method = opts?.method ?? 'GET';
    if (String(url).startsWith('/ticket-checklist-templates') && method === 'GET') {
      return jsonResponse({ data: [PARTNER_WIDE, templateFrom()] });
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  });
});

describe('TicketChecklistTemplatesPage (#5808 W02)', () => {
  it('renders the All organizations badge on a partner-wide template', async () => {
    render(<TicketChecklistTemplatesPage />);
    expect(await screen.findByTestId('checklist-template-all-orgs-badge')).toBeTruthy();
  });

  it('does not render the badge on an org-owned template', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ data: [templateFrom()] }));
    render(<TicketChecklistTemplatesPage />);
    await screen.findByTestId('checklist-template-tpl-org');
    expect(screen.queryByTestId('checklist-template-all-orgs-badge')).toBeNull();
  });

  it('shows the ownerScope selector on CREATE for a partner admin', async () => {
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-add'));
    expect(await screen.findByTestId('checklist-template-owner')).toBeTruthy();
  });

  it('hides the selector for a user who fails canManagePartnerWide', async () => {
    state.canManagePartnerWide = false;
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-add'));
    await screen.findByTestId('checklist-template-name');
    expect(screen.queryByTestId('checklist-template-owner')).toBeNull();
  });

  it('hides the selector for an org-scope user', async () => {
    state.isPartnerScope = false;
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-add'));
    await screen.findByTestId('checklist-template-name');
    expect(screen.queryByTestId('checklist-template-owner')).toBeNull();
  });

  it('does NOT show the selector when EDITING an existing template', async () => {
    // Ownership is create-only. A visible selector on edit would promise a
    // re-homing the API refuses with a 400.
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-edit-tpl-org'));
    await screen.findByTestId('checklist-template-name');
    expect(screen.queryByTestId('checklist-template-owner')).toBeNull();
  });

  it('labels the instructions field as internal-only', async () => {
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-add'));
    expect(
      (await screen.findByTestId('checklist-template-instructions-hint')).textContent,
    ).toMatch(/never shown to the customer/i);
  });

  it('POSTs ownerScope partner when the partner option is chosen', async () => {
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-add'));
    fireEvent.change(await screen.findByTestId('checklist-template-name'), {
      target: { value: 'Offboarding' },
    });
    fireEvent.click(screen.getByTestId('checklist-template-owner-partner'));
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ data: templateFrom({ id: 'tpl-new', orgId: null, ownerScope: 'partner' }) }),
    );
    fireEvent.click(screen.getByTestId('checklist-template-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, o]) => (o as RequestInit | undefined)?.method === 'POST');
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit).body));
      expect(body.ownerScope).toBe('partner');
      // No orgId is sent for a partner-wide template — org_id must stay NULL.
      expect(body.orgId).toBeUndefined();
    });
  });

  it('PATCH never carries ownerScope — ownership is create-only', async () => {
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-edit-tpl-org'));
    fireEvent.change(await screen.findByTestId('checklist-template-name'), {
      target: { value: 'Renamed' },
    });
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ data: templateFrom({ name: 'Renamed' }) }),
    );
    fireEvent.click(screen.getByTestId('checklist-template-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([, o]) => (o as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(call).toBeDefined();
      const body = JSON.parse(String((call![1] as RequestInit).body));
      expect(body).not.toHaveProperty('ownerScope');
      expect(body).not.toHaveProperty('orgId');
    });
  });

  it('hides edit and delete on a partner-wide template for a non-admin', async () => {
    state.canManagePartnerWide = false;
    render(<TicketChecklistTemplatesPage />);
    await screen.findByTestId('checklist-template-tpl-partner');
    expect(screen.queryByTestId('checklist-template-edit-tpl-partner')).toBeNull();
    expect(screen.queryByTestId('checklist-template-delete-tpl-partner')).toBeNull();
    // Positive control: the ORG-owned template stays editable for the same user.
    expect(screen.getByTestId('checklist-template-edit-tpl-org')).toBeTruthy();
  });

  it('surfaces a 403 PARTNER_WIDE_WRITE_DENIED instead of failing silently', async () => {
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-add'));
    fireEvent.change(await screen.findByTestId('checklist-template-name'), {
      target: { value: 'Blocked' },
    });
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ error: 'Nope', code: 'PARTNER_WIDE_WRITE_DENIED' }, 403),
    );
    fireEvent.click(screen.getByTestId('checklist-template-submit'));

    expect(await screen.findByTestId('checklist-template-form-error')).toBeTruthy();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
  });

  it('shows a load failure instead of an empty list', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'boom' }, 500));
    render(<TicketChecklistTemplatesPage />);
    expect(await screen.findByTestId('checklist-templates-error')).toBeTruthy();
    fetchMock.mockImplementation(async () => jsonResponse({ data: [] }));
    fireEvent.click(screen.getByTestId('checklist-templates-error-retry'));
    expect(await screen.findByTestId('checklist-template-add')).toBeTruthy();
    expect(screen.queryByTestId('checklist-templates-error')).toBeNull();
  });

  describe('duplicate (#9180)', () => {
    it('POSTs /duplicate for the source and adds the copy to the list', async () => {
      const copy = templateFrom({ id: 'tpl-copy', name: 'Copy of Laptop refresh' });
      fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
        const method = opts?.method ?? 'GET';
        if (url === '/ticket-checklist-templates/tpl-org/duplicate' && method === 'POST') {
          return jsonResponse({ data: copy }, 201);
        }
        if (String(url).startsWith('/ticket-checklist-templates') && method === 'GET') {
          return jsonResponse({ data: [templateFrom()] });
        }
        return jsonResponse({ error: 'unexpected' }, 500);
      });
      render(<TicketChecklistTemplatesPage />);
      fireEvent.click(await screen.findByTestId('checklist-template-duplicate-tpl-org'));
      expect(await screen.findByTestId('checklist-template-tpl-copy')).toBeTruthy();
      const call = fetchMock.mock.calls.find((c) => c[0] === '/ticket-checklist-templates/tpl-org/duplicate');
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({});
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    });

    it('hides duplicate on a partner-wide template for a user who fails canManagePartnerWide', async () => {
      state.canManagePartnerWide = false;
      render(<TicketChecklistTemplatesPage />);
      await screen.findByTestId('checklist-template-tpl-partner');
      expect(screen.queryByTestId('checklist-template-duplicate-tpl-partner')).toBeNull();
      expect(screen.getByTestId('checklist-template-duplicate-tpl-org')).toBeTruthy();
    });

    it('toasts a failed duplicate and leaves the list unchanged', async () => {
      render(<TicketChecklistTemplatesPage />);
      fireEvent.click(await screen.findByTestId('checklist-template-duplicate-tpl-org'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    });
  });

  describe('steps', () => {
    const step = (id: string, label: string, sortOrder: number) => ({ id, templateId: 'tpl-org', label, detail: null, sortOrder });
    const STEPS = [step('i1', 'Back up', 0), step('i2', 'Wipe disk', 1), step('i3', 'Hand over', 2)];
    const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
    const shown = () => screen.getAllByTestId(/^checklist-template-step-label-/).map((el) => el.textContent);

    const open = async (answer: (method: string, body: Record<string, unknown>) => unknown) => {
      fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') return jsonResponse({ data: [templateFrom({ items: STEPS })] });
        return jsonResponse({ data: answer(method, init?.body ? JSON.parse(String(init.body)) : {}) });
      });
      render(<TicketChecklistTemplatesPage />);
      await screen.findByTestId('checklist-template-item-i1');
    };

    it('asks before it deletes a step, and names it', async () => {
      await open(() => null);
      fireEvent.click(screen.getByTestId('checklist-template-item-remove-i2'));
      expect(screen.getByTestId('checklist-template-item-delete-dialog')).toHaveTextContent('“Wipe disk” is removed from the template “Laptop refresh”');
      expect(writes()).toHaveLength(0);

      fireEvent.click(screen.getByTestId('checklist-template-item-delete-confirm'));
      await waitFor(() => expect(shown()).toEqual(['Back up', 'Hand over']));
      expect(writes()[0]).toEqual(['/ticket-checklist-templates/items/i2', { method: 'DELETE' }]);
      expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Step deleted' });
    });

    it('renames a step', async () => {
      await open((_method, body) => ({ ...STEPS[1], ...body }));
      fireEvent.click(screen.getByTestId('checklist-template-item-edit-i2'));
      const input = screen.getByTestId('checklist-template-item-rename');
      expect(input).toHaveValue('Wipe disk');
      fireEvent.change(input, { target: { value: ' Wipe the disk ' } });
      fireEvent.submit(input);

      await waitFor(() => expect(shown()).toEqual(['Back up', 'Wipe the disk', 'Hand over']));
      expect(writes()[0]).toMatchObject(['/ticket-checklist-templates/items/i2', { method: 'PATCH', body: '{"label":"Wipe the disk"}' }]);
      expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Step saved' });
    });

    it('asks before another step or Cancel drops a half-typed one', async () => {
      await open(() => null);
      fireEvent.click(screen.getByTestId('checklist-template-item-edit-i1'));
      fireEvent.change(screen.getByTestId('checklist-template-item-rename'), { target: { value: 'Back up twice' } });
      fireEvent.click(screen.getByTestId('checklist-template-item-edit-i2'));
      expect(screen.getByTestId('checklist-template-item-rename')).toHaveValue('Back up twice');
      fireEvent.click(screen.getByTestId('settings-discard-confirm'));
      expect(screen.getByTestId('checklist-template-item-rename')).toHaveValue('Wipe disk');
      fireEvent.click(screen.getByTestId('checklist-template-item-cancel'));
      expect(screen.queryByTestId('checklist-template-item-rename')).toBeNull();
    });

    describe('when somebody else changed the steps', () => {
      /** The first read shows STEPS; every write is refused; later reads give `later` (null: no such template). */
      const refuse = async (status: number, error: string, later: typeof STEPS | null | 'fails') => {
        let written = false;
        fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
          if ((init?.method ?? 'GET') !== 'GET') { written = true; return jsonResponse({ error }, status); }
          if (written && later === 'fails') return jsonResponse({ error: 'down' }, 500);
          return jsonResponse({ data: written && !later ? [] : [templateFrom({ items: written ? (later as typeof STEPS) : STEPS })] });
        });
        render(<TicketChecklistTemplatesPage />);
        await screen.findByTestId('checklist-template-item-i1');
      };
      const ADDED = [...STEPS, step('i4', 'Order cable', 3)];
      const CHANGED = 'That was not done: the steps of “Laptop refresh” changed in the meantime. The list shows them as they are now.';

      it('reads them again after a refused move, says so, and the next move works', async () => {
        await refuse(400, 'mismatch', ADDED);
        fireEvent.click(screen.getByTestId('checklist-template-item-down-i1'));
        await waitFor(() => expect(shown()).toEqual(['Back up', 'Wipe disk', 'Hand over', 'Order cable']));
        expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'error', message: CHANGED }]]);
        fetchMock.mockImplementation(async () => jsonResponse({ data: null }));
        fireEvent.click(screen.getByTestId('checklist-template-item-down-i1'));
        await waitFor(() => expect(shown()).toEqual(['Wipe disk', 'Back up', 'Hand over', 'Order cable']));
        expect(JSON.parse(String(writes().at(-1)![1]!.body))).toEqual({ itemIds: ['i2', 'i1', 'i3', 'i4'] });
      });

      it('keeps the new text of a step that is gone, as a new step', async () => {
        await refuse(404, 'Not found', [STEPS[0]!, STEPS[2]!]);
        fireEvent.click(screen.getByTestId('checklist-template-item-edit-i2'));
        fireEvent.change(screen.getByTestId('checklist-template-item-rename'), { target: { value: 'Wipe twice' } });
        fireEvent.submit(screen.getByTestId('checklist-template-item-form'));
        expect(await screen.findByTestId('checklist-template-item-label')).toHaveValue('Wipe twice');
        expect(shown()).toEqual(['Back up', 'Hand over']);
        expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'error',
          message: 'The step “Wipe disk” was deleted in the meantime. Your text is now in the field for a new step.' }]]);
      });

      it('closes the question about a step that is gone', async () => {
        await refuse(404, 'Not found', [STEPS[0]!, STEPS[2]!]);
        fireEvent.click(screen.getByTestId('checklist-template-item-remove-i2'));
        fireEvent.click(screen.getByTestId('checklist-template-item-delete-confirm'));
        await waitFor(() => expect(shown()).toEqual(['Back up', 'Hand over']));
        await waitFor(() => expect(screen.queryByTestId('checklist-template-item-delete-dialog')).toBeNull());
        expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'error', message: CHANGED }]]);
      });

      it('takes a template away that is gone', async () => {
        await refuse(404, 'Not found', null);
        fireEvent.click(screen.getByTestId('checklist-template-item-down-i1'));
        await waitFor(() => expect(screen.queryByTestId('checklist-template-item-i1')).toBeNull());
        expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'error', message: 'The template “Laptop refresh” is no longer there.' }]]);
      });

      it.each([['nothing changed', STEPS], ['the list cannot be read', 'fails' as const]])('gives the reason of the server when %s, and keeps the list', async (_why, later) => {
        await refuse(409, 'The reason', later);
        fireEvent.click(screen.getByTestId('checklist-template-item-down-i1'));
        await waitFor(() => expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'error', message: 'The reason' }]]));
        expect(shown()).toEqual(['Back up', 'Wipe disk', 'Hand over']);
      });
    });

    it('moves a step, and offers no arrow past either end', async () => {
      await open((_method, body) => (body.itemIds as string[]).map((id, i) => ({ ...STEPS.find((s) => s.id === id)!, sortOrder: i })));
      expect(screen.getByTestId('checklist-template-item-up-i1')).toBeDisabled();
      expect(screen.getByTestId('checklist-template-item-down-i3')).toBeDisabled();
      fireEvent.click(screen.getByTestId('checklist-template-item-up-i3'));

      await waitFor(() => expect(shown()).toEqual(['Back up', 'Hand over', 'Wipe disk']));
      expect(writes()[0]).toMatchObject(['/ticket-checklist-templates/tpl-org/items/reorder', { method: 'POST', body: '{"itemIds":["i1","i3","i2"]}' }]);
      expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Order saved' });
    });

    it('is only shown to a user who may not write tickets', async () => {
      state.permissions = [{ resource: 'tickets', action: 'read' }];
      await open(() => null);
      expect(screen.queryByTestId('checklist-template-item-edit-i1')).toBeNull();
      expect(screen.queryByTestId('checklist-template-item-remove-i1')).toBeNull();
      expect(screen.queryByTestId('checklist-template-add')).toBeNull();
    });
  });

  it('calls a switched-off template inactive', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ data: [templateFrom({ isActive: false })] }));
    render(<TicketChecklistTemplatesPage />);
    expect(await screen.findByTestId('checklist-template-inactive-tpl-org')).toHaveTextContent(/^Inactive$/);
  });

  it('says that a changed template is saved, and asks before typed text is dropped', async () => {
    render(<TicketChecklistTemplatesPage />);
    fireEvent.click(await screen.findByTestId('checklist-template-edit-tpl-org'));
    fireEvent.change(screen.getByTestId('checklist-template-name'), { target: { value: 'Laptop swap' } });
    fireEvent.keyDown(screen.getByTestId('checklist-template-name'), { key: 'Escape' });
    expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('checklist-template-name')).toHaveValue('Laptop swap');

    fetchMock.mockImplementationOnce(async () => jsonResponse({ data: templateFrom({ name: 'Laptop swap' }) }));
    fireEvent.click(screen.getByTestId('checklist-template-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Template saved' }));
  });
});
