/**
 * Tool Catalog W05 (#5220) Task D3 — Flow limits settings. The one home of the
 * flow caps: partner default, org override that may only lower it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowLimitsViewDto } from '@breeze/shared';

const api = vi.hoisted(() => ({ getFlowLimits: vi.fn(), saveFlowLimits: vi.fn() }));
vi.mock('../flows/api', () => api);
const gate = vi.hoisted(() => ({ value: { enabled: true, loaded: true } }));
const config = vi.hoisted(() => ({ ok: true, reload: vi.fn() }));
vi.mock('../../stores/featuresStore', () => ({
  useFlowsGate: () => gate.value,
  useFeaturesStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ loaded: gate.value.loaded, configOk: config.ok, reloading: false }),
    { getState: () => ({ reload: config.reload }) },
  ),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: unknown) => unknown) => {
    const st = { organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }], currentOrgId: null };
    return sel ? sel(st) : st;
  },
}));

const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../shared/Toast', () => toast);

import { ActionError } from '@/lib/runAction';
import FlowLimitsSettings from './FlowLimitsSettings';
import { asksBeforeLeaving } from './unsavedFormsFixture';

const DEFAULTS = { monthlyRunsPerOwner: 100_000, monthlyRunsPerFlow: 10_000, aiTokensPerRun: 100_000 };
const CEILINGS = { monthlyRunsPerOwner: 1_000_000, monthlyRunsPerFlow: 100_000, aiTokensPerRun: 1_000_000 };

function partnerView(over: Partial<FlowLimitsViewDto> = {}): FlowLimitsViewDto {
  return {
    level: 'partner', partnerId: 'p-1', orgId: null,
    stored: { monthlyRunsPerOwner: null, monthlyRunsPerFlow: 500, aiTokensPerRun: null },
    limits: {
      effective: { monthlyRunsPerOwner: 100_000, monthlyRunsPerFlow: 500, aiTokensPerRun: 100_000 },
      source: { monthlyRunsPerOwner: 'default', monthlyRunsPerFlow: 'partner', aiTokensPerRun: 'default' },
      partnerCeiling: null,
    },
    defaults: DEFAULTS, ceilings: CEILINGS, canManage: true, ...over,
  };
}
function orgView(over: Partial<FlowLimitsViewDto> = {}): FlowLimitsViewDto {
  return {
    level: 'org', partnerId: 'p-1', orgId: 'org-1',
    stored: { monthlyRunsPerOwner: null, monthlyRunsPerFlow: 100, aiTokensPerRun: 9_000 },
    limits: {
      effective: { monthlyRunsPerOwner: 100_000, monthlyRunsPerFlow: 100, aiTokensPerRun: 2_000 },
      source: { monthlyRunsPerOwner: 'default', monthlyRunsPerFlow: 'org', aiTokensPerRun: 'partner' },
      partnerCeiling: { monthlyRunsPerOwner: 100_000, monthlyRunsPerFlow: 500, aiTokensPerRun: 2_000 },
    },
    defaults: DEFAULTS, ceilings: CEILINGS, canManage: true, ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  gate.value = { enabled: true, loaded: true };
  config.ok = true;
  api.getFlowLimits.mockImplementation(async (orgId?: string) => (orgId ? orgView() : partnerView()));
  api.saveFlowLimits.mockImplementation(async () => partnerView());
});

describe('FlowLimitsSettings', () => {
  it('partner level: stored values fill the fields; a blank field shows the inherited value and its source', async () => {
    render(<FlowLimitsSettings />);
    expect(((await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow')) as HTMLInputElement).value).toBe('500');
    expect((screen.getByTestId('flow-limit-input-monthlyRunsPerOwner') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('flow-limit-inherited-monthlyRunsPerOwner').textContent).toMatch(/100,000.*platform default/);
  });

  it('org level: the partner value is the ceiling and says so; a raise is refused client-side', async () => {
    const user = userEvent.setup();
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.selectOptions(screen.getByTestId('flow-limits-level'), 'org-1');
    expect(api.getFlowLimits).toHaveBeenLastCalledWith('org-1');
    expect((await screen.findByTestId('flow-limit-ceiling-monthlyRunsPerFlow')).textContent).toMatch(/only lower.*500/i);
    // A stored value above the ceiling is visible but marked as not applying.
    expect(screen.getByTestId('flow-limit-above-aiTokensPerRun').textContent).toMatch(/9,000/);
    const input = screen.getByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.clear(input);
    await user.type(input, '501');
    expect(screen.getByTestId('flow-limit-error-monthlyRunsPerFlow').textContent).toMatch(/500 or lower/);
    await user.click(screen.getByTestId('flow-limits-save'));
    expect(api.saveFlowLimits).not.toHaveBeenCalled();
  });

  it('keeps the chosen organization in the hash, so a reload opens the same level', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.selectOptions(screen.getByTestId('flow-limits-level'), 'org-1');
    expect(window.location.hash).toBe('#org=org-1');
    unmount();

    render(<FlowLimitsSettings />);
    expect(await screen.findByTestId('flow-limit-ceiling-monthlyRunsPerFlow')).toBeTruthy();
    expect(api.getFlowLimits).toHaveBeenLastCalledWith('org-1');
    const picker = await screen.findByTestId('flow-limits-level') as HTMLSelectElement;
    expect(picker.value).toBe('org-1');

    await user.selectOptions(picker, 'Partner default');
    await waitFor(() => expect(screen.queryByTestId('flow-limit-ceiling-monthlyRunsPerFlow')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it('an organization that is not in the list falls back to the partner default', async () => {
    window.location.hash = '#org=org-gone';
    render(<FlowLimitsSettings />);
    expect(((await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow')) as HTMLInputElement).value).toBe('500');
    expect(api.getFlowLimits).not.toHaveBeenCalledWith('org-gone');
    expect((screen.getByTestId('flow-limits-level') as HTMLSelectElement).value).toBe('__partner__');
  });

  it('an organization caller gets no level picker, also with an organization in the hash', async () => {
    window.location.hash = '#org=org-1';
    api.getFlowLimits.mockResolvedValue(orgView({ canManage: false }));
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limits-readonly');
    await waitFor(() => expect(screen.queryByTestId('flow-limits-level')).toBeNull());
  });

  it('saves only the changed fields; clearing a field sends null (inherit)', async () => {
    const user = userEvent.setup();
    render(<FlowLimitsSettings />);
    const perFlow = await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.clear(perFlow);
    await user.type(screen.getByTestId('flow-limit-input-aiTokensPerRun'), '5000');
    await user.click(screen.getByTestId('flow-limits-save'));
    await waitFor(() => expect(api.saveFlowLimits).toHaveBeenCalledWith({ limits: { monthlyRunsPerFlow: null, aiTokensPerRun: 5000 } }));
  });

  it('an org save names the org', async () => {
    const user = userEvent.setup();
    api.saveFlowLimits.mockResolvedValue(orgView());
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.selectOptions(screen.getByTestId('flow-limits-level'), 'org-1');
    const input = await screen.findByTestId('flow-limit-input-monthlyRunsPerOwner');
    await user.type(input, '10');
    await user.click(screen.getByTestId('flow-limits-save'));
    await waitFor(() => expect(api.saveFlowLimits).toHaveBeenCalledWith({ orgId: 'org-1', limits: { monthlyRunsPerOwner: 10 } }));
  });

  it("a server ceiling refusal is shown on the field (it is not toasted)", async () => {
    const user = userEvent.setup();
    api.saveFlowLimits.mockRejectedValue(new ActionError('x', 422, undefined, { error: 'limit_above_partner_ceiling', field: 'monthlyRunsPerOwner', ceiling: 7 }));
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.selectOptions(screen.getByTestId('flow-limits-level'), 'org-1');
    await user.type(await screen.findByTestId('flow-limit-input-monthlyRunsPerOwner'), '10');
    await user.click(screen.getByTestId('flow-limits-save'));
    expect((await screen.findByTestId('flow-limit-error-monthlyRunsPerOwner')).textContent).toMatch(/7 or lower/);
  });

  it('a ceiling refusal without field/ceiling is not silent: it toasts the save failure', async () => {
    const user = userEvent.setup();
    api.saveFlowLimits.mockRejectedValue(new ActionError('x', 422, undefined, { error: 'limit_above_partner_ceiling' }));
    render(<FlowLimitsSettings />);
    await user.type(await screen.findByTestId('flow-limit-input-aiTokensPerRun'), '5000');
    await user.click(screen.getByTestId('flow-limits-save'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Could not save the flow limits.' }));
  });

  it('the level picker is disabled while a save is in flight, and a save result for a level that is no longer selected is ignored', async () => {
    const user = userEvent.setup();
    let resolveSave: (v: FlowLimitsViewDto) => void = () => {};
    api.saveFlowLimits.mockImplementation(() => new Promise<FlowLimitsViewDto>((r) => { resolveSave = r; }));
    render(<FlowLimitsSettings />);
    await user.type(await screen.findByTestId('flow-limit-input-aiTokensPerRun'), '5000');
    await user.click(screen.getByTestId('flow-limits-save'));
    const picker = screen.getByTestId('flow-limits-level') as HTMLSelectElement;
    await waitFor(() => expect(picker.disabled).toBe(true));
    // Force a level change anyway (a disabled control can still be driven programmatically).
    fireEvent.change(picker, { target: { value: 'org-1' } });
    // The typed value is not saved yet, so the change asks first.
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(api.getFlowLimits).toHaveBeenLastCalledWith('org-1'));
    await screen.findByTestId('flow-limit-ceiling-monthlyRunsPerFlow');
    resolveSave(partnerView({ stored: { monthlyRunsPerOwner: null, monthlyRunsPerFlow: 777, aiTokensPerRun: 5000 } }));
    await waitFor(() => expect(picker.disabled).toBe(false));
    expect((screen.getByTestId('flow-limit-input-monthlyRunsPerFlow') as HTMLInputElement).value).toBe('100');
    expect(screen.getByTestId('flow-limit-ceiling-monthlyRunsPerFlow')).toBeTruthy();
  });

  it('read-only when the caller cannot manage the level; an org-scope caller gets no level picker', async () => {
    api.getFlowLimits.mockResolvedValue(orgView({ canManage: false }));
    render(<FlowLimitsSettings />);
    expect(await screen.findByTestId('flow-limits-readonly')).toBeTruthy();
    expect((screen.getByTestId('flow-limit-input-monthlyRunsPerFlow') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId('flow-limits-save')).toBeNull();
    expect(screen.queryByTestId('flow-limits-level')).toBeNull();
  });

  it('a load failure offers Retry; flows off says so and requests nothing', async () => {
    api.getFlowLimits.mockRejectedValueOnce(new ActionError('boom', 500));
    const { unmount } = render(<FlowLimitsSettings />);
    fireEvent.click(await screen.findByTestId('flow-limits-error-retry'));
    expect(await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow')).toBeTruthy();
    expect(screen.queryByTestId('flow-limits-error')).toBeNull();
    unmount();
    vi.clearAllMocks();
    gate.value = { enabled: false, loaded: true };
    render(<FlowLimitsSettings />);
    expect(screen.queryByTestId('flow-limits')).toBeNull();
    expect(screen.getByText('Flows are turned off on this server.')).toBeTruthy();
    expect(api.getFlowLimits).not.toHaveBeenCalled();
  });

  it('offers Retry when it is not known whether flows are on', () => {
    gate.value = { enabled: false, loaded: true };
    config.ok = false;
    render(<FlowLimitsSettings />);
    fireEvent.click(screen.getByTestId('flows-config-failed-retry'));
    expect(config.reload).toHaveBeenCalled();
  });

  it('says that access is missing on a 403', async () => {
    api.getFlowLimits.mockRejectedValueOnce(new ActionError('forbidden', 403));
    render(<FlowLimitsSettings />);
    expect((await screen.findByTestId('flow-limits-error')).textContent).toContain('Access denied');
  });
});

describe('FlowLimitsSettings: unsaved limits', () => {
  const type = async (value: string) =>
    fireEvent.change(await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow'), { target: { value } });

  it('asks before leaving while a limit is changed, also after a failed save, not once it is put back or saved', async () => {
    render(<FlowLimitsSettings />);
    await type('400');
    expect(asksBeforeLeaving()).toBe(true);
    await type('500');
    expect(asksBeforeLeaving()).toBe(false);

    await type('400');
    api.saveFlowLimits.mockRejectedValueOnce(new ActionError('x', 500));
    fireEvent.click(screen.getByTestId('flow-limits-save'));
    await waitFor(() => expect(screen.getByTestId('flow-limits-save')).not.toHaveAttribute('aria-disabled'));
    expect(asksBeforeLeaving()).toBe(true);

    const saved = partnerView();
    api.saveFlowLimits.mockResolvedValueOnce({ ...saved, stored: { ...saved.stored, monthlyRunsPerFlow: 400 } });
    fireEvent.click(screen.getByTestId('flow-limits-save'));
    await waitFor(() => expect(asksBeforeLeaving()).toBe(false));
  });

  it('asks before another level, by the picker and by the hash, and stays when that is refused', async () => {
    const refuse = async () => {
      await screen.findByTestId('settings-discard-dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    };
    render(<FlowLimitsSettings />);
    await type('400');
    const picker = screen.getByTestId('flow-limits-level');
    fireEvent.change(picker, { target: { value: 'org-1' } });
    await refuse();
    expect(picker).toHaveValue('__partner__');

    window.location.hash = '#org=org-1';
    await refuse();
    expect(window.location.hash).toBe('');
    expect(screen.getByTestId('flow-limit-input-monthlyRunsPerFlow')).toHaveValue(400);
    expect(api.getFlowLimits).toHaveBeenCalledTimes(1);

    fireEvent.change(picker, { target: { value: 'org-1' } });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(api.getFlowLimits).toHaveBeenLastCalledWith('org-1'));
  });
});

describe('FlowLimitsSettings: with a screen reader and the keyboard', () => {
  const input = (key: string) => screen.getByTestId(`flow-limit-input-${key}`);
  const save = () => screen.getByTestId('flow-limits-save');

  it('Save with a wrong limit puts the focus in the first one, with the reason tied to it', async () => {
    const user = userEvent.setup();
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.type(input('monthlyRunsPerOwner'), '5000000');
    await user.type(input('aiTokensPerRun'), '0');
    expect(input('monthlyRunsPerOwner')).toBeInvalid();
    expect(input('monthlyRunsPerOwner')).toHaveAccessibleDescription(/1,000,000/);
    await user.tab();
    expect(save()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input('monthlyRunsPerOwner')).toHaveFocus();
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(api.saveFlowLimits).not.toHaveBeenCalled();
  });

  it('ties the inherited value and the partner ceiling to the field', async () => {
    window.location.hash = '#org=org-1';
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-ceiling-monthlyRunsPerOwner');
    for (const id of ['inherited', 'ceiling']) {
      const text = screen.getByTestId(`flow-limit-${id}-monthlyRunsPerOwner`).textContent!;
      expect(input('monthlyRunsPerOwner')).toHaveAccessibleDescription(expect.stringContaining(text));
    }
  });

  it('saves with Enter in a field, once, and the focus stays there; a refusal of the server comes back to its field', async () => {
    const user = userEvent.setup();
    let refuse!: (error: unknown) => void;
    api.saveFlowLimits.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.type(input('aiTokensPerRun'), '5000{Enter}');
    expect(input('aiTokensPerRun')).not.toBeDisabled();
    expect(input('aiTokensPerRun')).toHaveAttribute('readonly');
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(api.saveFlowLimits).toHaveBeenCalledTimes(1);
    expect(input('aiTokensPerRun')).toHaveFocus();
    save().focus();
    refuse(new ActionError('x', 422, undefined, { error: 'limit_above_partner_ceiling', field: 'aiTokensPerRun', ceiling: 7 }));
    await waitFor(() => expect(input('aiTokensPerRun')).toHaveFocus());
    expect(input('aiTokensPerRun')).toHaveAccessibleDescription(/7 or lower/);
  });

  it('a late refusal leaves alone who went on to another control', async () => {
    const user = userEvent.setup();
    let refuse!: (error: unknown) => void;
    api.saveFlowLimits.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    render(<FlowLimitsSettings />);
    await screen.findByTestId('flow-limit-input-monthlyRunsPerFlow');
    await user.type(input('aiTokensPerRun'), '5000{Enter}');
    input('monthlyRunsPerOwner').focus();
    refuse(new ActionError('x', 422, undefined, { error: 'limit_above_partner_ceiling', field: 'aiTokensPerRun', ceiling: 7 }));
    await screen.findByTestId('flow-limit-error-aiTokensPerRun');
    expect(input('monthlyRunsPerOwner')).toHaveFocus();
  });
});
