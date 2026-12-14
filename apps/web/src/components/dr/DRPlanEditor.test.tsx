import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DR_STEP_TYPES, normalizeDrStepType } from '@breeze/shared';
import DRPlanEditor from './DRPlanEditor';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const deviceOptionsPayload = {
  data: [
    { id: 'd-99', hostname: 'zzz-dr-device', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null },
  ],
  page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
};

// Two DR step types belong to hidden features in the feature maturity registry
// (vm_restore_from_backup, vm_instant_boot); these tests preview both so every
// step type stays selectable.
beforeEach(() => {
  useFeaturesStore.setState({
    loaded: true,
    configOk: true,
    previewFeatures: ['backup_vm_restore_new', 'backup_instant_boot'],
  });
});

describe('DRPlanEditor device options', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
  });

  it('lets each recovery group search authorized server options', async () => {
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('zzz-dr-device')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
  });
});

describe('DRPlanEditor step type', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('refuses to save a group without a step type', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    const deviceRow = await screen.findByText('zzz-dr-device');
    fireEvent.click(deviceRow.closest('label')!.querySelector('input')!);

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    expect(await screen.findByText('Choose a step type for each recovery group.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/dr/plans' && (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('scrolls to the error banner on every repeat submit, even when the same validation error recurs', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
    // jsdom has no scrollIntoView implementation; stub it inline, and undo the
    // stub afterward — a global HTMLElement.prototype mutation left in place
    // leaks into every later test in this file (order-dependent pollution).
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
      const save = screen.getByText('Save plan').closest('button')!;
      await waitFor(() => expect(save).not.toBeDisabled());

      // First submit with an empty plan name: handleSave sets the error from
      // undefined -> 'Plan name is required.', a genuine transition, so this
      // scroll has always worked.
      fireEvent.click(save);
      expect(await screen.findByText('Plan name is required.')).toBeInTheDocument();
      await waitFor(() => expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1));

      // Second submit still has an empty name: handleSave calls setError(undefined)
      // then setError('Plan name is required.') in the same handler — React
      // batches those into one commit, so useScrollToError never observes the
      // transition through `undefined` and must not skip the re-scroll.
      fireEvent.click(save);
      await waitFor(() => expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(2));
    } finally {
      // @ts-expect-error restoring jsdom's actual lack of scrollIntoView
      delete HTMLElement.prototype.scrollIntoView;
    }
  });

  it('serialises BARE_METAL_REBUILD options into restoreConfig on save', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans' && method === 'POST') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups' && method === 'POST') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });

    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    fireEvent.change(screen.getByTestId('dr-group-step-type'), { target: { value: 'BARE_METAL_REBUILD' } });

    const deviceRows = await screen.findAllByText('zzz-dr-device');
    // First picker is the group device selection (multi), second the Linux rebuild host (single).
    fireEvent.click(deviceRows[0]!.closest('label')!.querySelector('input')!);
    fireEvent.click(deviceRows[1]!.closest('label')!.querySelector('input')!);
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), { target: { value: '/srv/rebuild' } });
    fireEvent.change(screen.getByTestId('dr-group-rebuild-wait-timeout'), { target: { value: '90' } });

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups' && (init as RequestInit | undefined)?.method === 'POST'
    );
    expect(groupCall).toBeDefined();
    const body = JSON.parse(String((groupCall![1] as RequestInit).body));
    expect(body.devices).toEqual(['d-99']);
    expect(body.restoreConfig).toEqual({
      commandType: 'BARE_METAL_REBUILD',
      snapshotSelection: 'latest_restorable',
      rebuildHostDeviceId: 'd-99',
      outputDir: '/srv/rebuild',
      waitTimeoutMinutes: 90,
    });
  });

  // #7087: a group whose timeout the operator never touched must carry the
  // 24 h default, not the old 4 h one that cancelled large rehearsals.
  it('saves a new rebuild group with the 1440-minute default wait timeout (#7087)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans' && method === 'POST') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups' && method === 'POST') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });
    const onSaved = vi.fn();

    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    fireEvent.change(screen.getByTestId('dr-group-step-type'), { target: { value: 'BARE_METAL_REBUILD' } });
    const deviceRows = await screen.findAllByText('zzz-dr-device');
    fireEvent.click(deviceRows[0]!.closest('label')!.querySelector('input')!);
    expect((screen.getByTestId('dr-group-rebuild-wait-timeout') as HTMLInputElement).value).toBe('1440');

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups' && (init as RequestInit | undefined)?.method === 'POST'
    );
    expect(JSON.parse(String((groupCall![1] as RequestInit).body)).restoreConfig.waitTimeoutMinutes).toBe(1440);
  });

  it('reads restoreConfig back into the form when editing and re-sends it unchanged', async () => {
    const onSaved = vi.fn();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') {
        return makeJsonResponse({
          data: {
            id: 'plan-1',
            name: 'Plan A',
            description: null,
            status: 'draft',
            rpoTargetMinutes: 60,
            rtoTargetMinutes: 240,
            groups: [
              {
                id: 'group-1',
                name: 'Tier 1',
                sequence: 0,
                dependsOnGroupId: null,
                devices: ['d-99'],
                estimatedDurationMinutes: 30,
                restoreConfig: { commandType: 'MSSQL_RESTORE', payload: { databaseName: 'erp' } },
              },
            ],
          },
        });
      }
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups/group-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });

    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    const select = (await screen.findByTestId('dr-group-step-type')) as HTMLSelectElement;
    // The stored upper-case spelling (#11856) loads as the canonical step type.
    expect(select.value).toBe('mssql_restore');

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups/group-1' && (init as RequestInit | undefined)?.method === 'PATCH'
    );
    const body = JSON.parse(String((groupCall![1] as RequestInit).body));
    // ...and is re-saved in the canonical spelling dispatch accepts.
    expect(body.restoreConfig).toEqual({ commandType: 'mssql_restore', payload: { databaseName: 'erp' } });
  });

  // #11856: the editor saved step types that execution refused. Every step type
  // the selector offers must be saved in a spelling the shared normaliser (the
  // one dispatch uses) maps to itself.
  it.each(DR_STEP_TYPES)('saves step type %s in the canonical spelling dispatch accepts (#11856)', async (stepType) => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans' && method === 'POST') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups' && method === 'POST') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });
    const onSaved = vi.fn();

    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Plan A' } });
    fireEvent.change(screen.getByPlaceholderText('Core services'), { target: { value: 'Tier 1' } });
    fireEvent.change(screen.getByTestId('dr-group-step-type'), { target: { value: stepType } });
    const deviceRows = await screen.findAllByText('zzz-dr-device');
    fireEvent.click(deviceRows[0]!.closest('label')!.querySelector('input')!);

    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const groupCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups' && (init as RequestInit | undefined)?.method === 'POST'
    );
    const { commandType } = JSON.parse(String((groupCall![1] as RequestInit).body)).restoreConfig;
    expect(commandType).toBe(stepType);
    expect(normalizeDrStepType(commandType)).toBe(commandType);
  });
});

// #6382: a save is a plan write followed by one write per group and cannot be
// rolled back from the browser. A group value the server rejects therefore used
// to commit the plan rename while telling the operator the save had failed, and
// the list behind the dialog kept the stale name until a manual reload.
describe('DRPlanEditor save atomicity (#6382)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  const editablePlanPayload = {
    data: {
      id: 'plan-1',
      name: 'Plan A',
      description: null,
      status: 'draft',
      rpoTargetMinutes: 60,
      rtoTargetMinutes: 240,
      groups: [
        {
          id: 'group-1',
          name: 'Tier 1',
          sequence: 0,
          dependsOnGroupId: null,
          devices: ['d-99'],
          estimatedDurationMinutes: 30,
          restoreConfig: {
            commandType: 'BARE_METAL_REBUILD',
            snapshotSelection: 'latest_restorable',
            outputDir: '/srv/rebuild',
            waitTimeoutMinutes: 90,
          },
        },
      ],
    },
  };

  const renderEditor = async (onPartialSave = vi.fn()) => {
    render(
      <DRPlanEditor
        open
        planId="plan-1"
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onPartialSave={onPartialSave}
      />
    );
    const save = (await screen.findByText('Save plan')).closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    // Dialog moves initial focus into the panel on the next animation frame.
    // Wait for it, or it can land after a later focus assertion and steal focus
    // (the #6494 banner-focus test failed intermittently on main this way).
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    return { save, onPartialSave };
  };

  it('refuses a relative rebuild output dir before issuing any write', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      return makeJsonResponse({}, false, 404);
    });

    const { save } = await renderEditor();
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: 'relative/out' },
    });
    fireEvent.click(save);

    expect(
      await screen.findByText(/output directory must be an absolute path/i)
    ).toBeInTheDocument();
    // The rename must NOT have been committed.
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/dr/plans/plan-1' && (init as RequestInit | undefined)?.method === 'PATCH'
      )
    ).toBe(false);
  });

  it('scrolls the error banner into view and focuses it on validation failure (#6494)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      return makeJsonResponse({}, false, 404);
    });

    // jsdom has no scrollIntoView implementation; stub it inline (not
    // through a separately-typed variable, which loses the prototype's own
    // call signature and fails astro check's ts(2322)).
    HTMLElement.prototype.scrollIntoView = vi.fn();

    const { save } = await renderEditor();
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: 'relative/out' },
    });
    fireEvent.click(save);

    const banner = await screen.findByText(/output directory must be an absolute path/i);
    await waitFor(() =>
      expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    );
    await waitFor(() => expect(banner).toHaveFocus());
  });

  it('refuses an over-long rebuild output dir before issuing any write', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      return makeJsonResponse({}, false, 404);
    });

    const { save } = await renderEditor();
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: `/srv/${'a'.repeat(1024)}` },
    });
    fireEvent.click(save);

    expect(
      await screen.findByText(/output directory must be an absolute path/i)
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/dr/plans/plan-1' && (init as RequestInit | undefined)?.method === 'PATCH'
      )
    ).toBe(false);
  });

  it('reports every failed group removal, not just the first', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') {
        return makeJsonResponse({
          data: {
            ...editablePlanPayload.data,
            groups: [
              editablePlanPayload.data.groups[0]!,
              { ...editablePlanPayload.data.groups[0]!, id: 'group-2', name: 'Tier 2', sequence: 1 },
              { ...editablePlanPayload.data.groups[0]!, id: 'group-3', name: 'Tier 3', sequence: 2 },
            ],
          },
        });
      }
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (/\/groups\/group-\d$/.test(url) && method === 'PATCH') return makeJsonResponse({ data: {} });
      if (/\/groups\/group-[23]$/.test(url) && method === 'DELETE') {
        return makeJsonResponse({ error: `cannot remove ${url.split('/').pop()}` }, false, 409);
      }
      return makeJsonResponse({}, false, 404);
    });

    const onPartialSave = vi.fn();
    const { save } = await renderEditor(onPartialSave);
    // Drop the last two groups so both removals are issued concurrently.
    const removeButtons = screen.getAllByRole('button', { name: /remove (recovery )?group/i });
    fireEvent.click(removeButtons[2]!);
    fireEvent.click(screen.getAllByRole('button', { name: /remove (recovery )?group/i })[1]!);
    await waitFor(() => expect(save).not.toBeDisabled());
    fireEvent.click(save);

    const banner = await screen.findByText(/cannot remove group-2/i);
    expect(banner.textContent).toMatch(/cannot remove group-3/i);
    await waitFor(() => expect(onPartialSave).toHaveBeenCalled());
  });

  it('reports a partially applied save and asks the caller to refetch', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(editablePlanPayload);
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups/group-1' && method === 'PATCH') {
        return makeJsonResponse({ error: 'invalid group' }, false, 400);
      }
      return makeJsonResponse({}, false, 404);
    });

    const onPartialSave = vi.fn();
    const { save } = await renderEditor(onPartialSave);
    fireEvent.change(screen.getByLabelText('Plan name'), { target: { value: 'Renamed plan' } });
    fireEvent.click(save);

    expect(await screen.findByText(/Part of this plan was saved/i)).toBeInTheDocument();
    await waitFor(() => expect(onPartialSave).toHaveBeenCalled());
  });
});

// W06d (Task 22, ruling D7): the API accepts a POSIX `/…` or a Windows
// drive-absolute `X:\…` output dir (no UNC), so the editor's pre-write check
// mirrors that instead of requiring a leading "/".
describe('DRPlanEditor rebuild output dir platforms (W06d)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  const planWithOutputDir = (outputDir: string) => ({
    data: {
      id: 'plan-1',
      name: 'Plan A',
      description: null,
      status: 'draft',
      rpoTargetMinutes: 60,
      rtoTargetMinutes: 240,
      groups: [
        {
          id: 'group-1',
          name: 'Tier 1',
          sequence: 0,
          dependsOnGroupId: null,
          devices: ['d-99'],
          estimatedDurationMinutes: 30,
          restoreConfig: {
            commandType: 'BARE_METAL_REBUILD',
            snapshotSelection: 'latest_restorable',
            outputDir,
            waitTimeoutMinutes: 90,
          },
        },
      ],
    },
  });

  function mockPlan(outputDir: string) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/devices/options')) return makeJsonResponse(deviceOptionsPayload);
      if (url === '/dr/plans/plan-1' && method === 'GET') return makeJsonResponse(planWithOutputDir(outputDir));
      if (url === '/dr/plans/plan-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'plan-1' } });
      if (url === '/dr/plans/plan-1/groups/group-1' && method === 'PATCH') return makeJsonResponse({ data: { id: 'group-1' } });
      return makeJsonResponse({}, false, 404);
    });
  }

  async function openAndSave(onSaved = vi.fn()) {
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    const save = (await screen.findByText('Save plan')).closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    return { save, onSaved };
  }

  const groupPatchBody = () => {
    const call = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/dr/plans/plan-1/groups/group-1' && (init as RequestInit | undefined)?.method === 'PATCH'
    );
    return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
  };

  it('saves a Windows drive-absolute output dir', async () => {
    mockPlan('/srv/rebuild');
    const { save, onSaved } = await openAndSave();
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: 'D:\\Rebuild\\out' },
    });
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupPatchBody()?.restoreConfig.outputDir).toBe('D:\\Rebuild\\out');
  });

  it('refuses a UNC output dir before issuing any write', async () => {
    mockPlan('/srv/rebuild');
    const { save } = await openAndSave();
    fireEvent.change(screen.getByTestId('dr-group-rebuild-output-dir'), {
      target: { value: '\\\\fileserver\\rebuild' },
    });
    fireEvent.click(save);

    expect(await screen.findByText(/output directory must be an absolute path/i)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(false);
  });

  it('shows the stored default as blank (the host default) and saves it back unchanged', async () => {
    mockPlan('/var/lib/breeze/rebuild/out');
    const { save, onSaved } = await openAndSave();
    expect((screen.getByTestId('dr-group-rebuild-output-dir') as HTMLInputElement).value).toBe('');
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(groupPatchBody()?.restoreConfig.outputDir).toBe('/var/lib/breeze/rebuild/out');
  });
});

// #12860: with many recovery groups the body grew past the panel and the
// footer (Cancel / Save plan) was clipped; the empty-name error scrolled
// before its banner existed and never pointed at the name field.
describe('DRPlanEditor layout and name validation (#12860)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(makeJsonResponse(deviceOptionsPayload));
  });

  const renderNewPlan = async () => {
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const save = screen.getByText('Save plan').closest('button')!;
    await waitFor(() => expect(save).not.toBeDisabled());
    // Let the Dialog's initial focus land first so it cannot steal focus later.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    return save;
  };

  it('scrolls the body between a fixed header and footer, with the save buttons outside the scroll region', async () => {
    const save = await renderNewPlan();
    const panel = screen.getByRole('dialog');
    const body = screen.getByLabelText('Plan name').closest('.overflow-y-auto') as HTMLElement;

    // jsdom has no layout, so assert the flex contract that bounds the body.
    expect(panel).toHaveClass('flex', 'flex-col', 'max-h-[92vh]', 'overflow-hidden');
    expect(body.parentElement).toBe(panel);
    expect(body).toHaveClass('min-h-0', 'flex-1');
    expect(body).not.toContainElement(save);
    expect(body).not.toContainElement(screen.getByText('Cancel').closest('button'));
    expect(save.closest('.border-t')).toHaveClass('shrink-0');
    expect(screen.getByText('Create Recovery Plan', { selector: 'h2' }).closest('.border-b')).toHaveClass('shrink-0');
  });

  it('marks the empty plan name invalid, focuses it, and scrolls to the banner without a null-ref warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      const save = await renderNewPlan();
      const nameInput = screen.getByLabelText('Plan name');
      expect(nameInput).not.toHaveAttribute('aria-invalid');

      fireEvent.click(save);
      expect(await screen.findByText('Plan name is required.')).toBeInTheDocument();
      await waitFor(() => expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[scrollErrorIntoView]'));
      expect(nameInput).toHaveAttribute('aria-invalid', 'true');
      await waitFor(() => expect(document.activeElement).toBe(nameInput));

      // A repeat of the same failure still scrolls and refocuses the field (#6494).
      save.focus();
      fireEvent.click(save);
      await waitFor(() => expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(document.activeElement).toBe(nameInput));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[scrollErrorIntoView]'));

      fireEvent.change(nameInput, { target: { value: 'Plan A' } });
      expect(nameInput).not.toHaveAttribute('aria-invalid');
    } finally {
      // @ts-expect-error restoring jsdom's actual lack of scrollIntoView
      delete HTMLElement.prototype.scrollIntoView;
    }
  });
});
