import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSESSMENT_AUTONOMY_LEVELS, ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS } from '@breeze/shared';
import type { WispState } from '@/stores/aiStore';

const h = vi.hoisted(() => ({
  runAction: vi.fn(),
  fetchWithAuth: vi.fn(),
  updateWisp: vi.fn(),
  showToast: vi.fn(),
  modal: null as null | { open: boolean; refresh?: Record<string, unknown>; onGranted: (w: unknown) => void; onRefreshed?: (g: unknown) => void },
}));
vi.mock('@/lib/runAction', () => ({
  runAction: (o: unknown) => h.runAction(o),
  ActionError: class ActionError extends Error { status = 0; },
}));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: (sel: (s: { isAuthenticated: boolean }) => unknown) => sel({ isAuthenticated: true }),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: (...a: unknown[]) => h.showToast(...a) }));
vi.mock('@/hooks/useEntitlement', () => ({ useEntitlement: () => ({ state: 'enabled', limits: {} }) }));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: (sel: (s: unknown) => unknown) => sel({ organizations: [] }) }));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: (sel: (s: unknown) => unknown) =>
    sel({
      exitWispMode: vi.fn(), setWispFocus: vi.fn(), updateWisp: h.updateWisp,
      closeSession: vi.fn(), enterWispMode: vi.fn(), sessionId: null, wisp: null,
    }),
}));
vi.mock('./WispGrantStepUpModal', () => ({
  default: (props: NonNullable<typeof h.modal>) => { h.modal = props; return null; },
}));

import { ActionError } from '@/lib/runAction';
import WispGrantSettingsPanel from './WispGrantSettingsPanel';
import { useWispGrantControls, type WispGrantSettingsControls } from './useWispGrantControls';

type Wisp = NonNullable<WispState>;
const G = 'g-1';

function wisp(overrides: Partial<Wisp> = {}): Wisp {
  return {
    grantId: G, threadId: 't-1', scopeOrgId: null, focusOrgId: null, focusOrgName: null, status: 'active',
    expiresAt: '2027-01-01T00:00:00.000Z', summary: '', budgetCentsPerDay: 200, floorTickMinutes: 30, wideningAvailable: false,
    ...overrides,
  };
}

let settings: WispGrantSettingsControls;
/** Holds the grant like the rail does, so a saved level re-renders the control and a failed one does not. */
function Harness({ w }: { w: Wisp }) {
  const [current, setCurrent] = useState(w);
  const controls = useWispGrantControls({
    wisp: current,
    orgName: null,
    onWispChange: (patch) => { h.updateWisp(patch); setCurrent((prev) => ({ ...prev, ...patch })); },
  });
  settings = controls.settings;
  return (
    <>
      <WispGrantSettingsPanel settings={controls.settings} className="" />
      {controls.dialogs}
    </>
  );
}
const renderPanel = (overrides: Partial<Wisp> = {}) => render(<Harness w={wisp(overrides)} />);
const radio = (level: string) => screen.getByTestId(`wisp-autonomy-${level}`) as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  h.modal = null;
  h.runAction.mockImplementation(async (o: { request: () => Promise<Response> }) => (await o.request()).json());
  h.fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: G, assessmentAutonomy: 'record_only' }) });
});

describe('Wisp grant settings: how far Wisp may act on what its checks find (#12956)', () => {
  it('lists every level in ladder order; only the selectable ones are enabled, the others say they are not available yet', () => {
    renderPanel({ assessmentAutonomy: 'ask' });
    const group = screen.getByTestId('wisp-settings-autonomy');
    const shown = [...group.querySelectorAll('input[type="radio"]')].map((el) => el.getAttribute('data-testid'));
    expect(shown).toEqual(ASSESSMENT_AUTONOMY_LEVELS.map((l) => `wisp-autonomy-${l}`));
    for (const level of ASSESSMENT_AUTONOMY_LEVELS) {
      const selectable = (ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS as readonly string[]).includes(level);
      expect(radio(level).disabled).toBe(!selectable);
      expect(screen.queryByTestId(`wisp-autonomy-${level}-unavailable`) !== null).toBe(!selectable);
    }
    expect(radio('record_only').disabled).toBe(false);
    expect(radio('ask').disabled).toBe(false);
    expect(radio('act_within_policy').disabled).toBe(true);
    expect(radio('full_auto').disabled).toBe(true);
    expect(screen.getByTestId('wisp-autonomy-full_auto-unavailable')).toHaveTextContent('Not available yet');
  });

  it('every level has its own label, never a raw key', () => {
    renderPanel({ assessmentAutonomy: 'ask' });
    const labels = ASSESSMENT_AUTONOMY_LEVELS.map((level) => radio(level).closest('label')?.textContent?.trim() ?? '');
    for (const label of labels) {
      expect(label).not.toBe('');
      expect(label).not.toMatch(/wisp\.settings\./);
    }
    expect(new Set(labels).size).toBe(ASSESSMENT_AUTONOMY_LEVELS.length);
  });

  it('checks the live level', () => {
    renderPanel({ assessmentAutonomy: 'record_only' });
    expect(radio('record_only')).toBeChecked();
    expect(radio('ask')).not.toBeChecked();
  });

  it('a grant the store holds no level for shows Ask first, the default every grant starts at', () => {
    renderPanel();
    expect(radio('ask')).toBeChecked();
  });

  it('sits in its own section, outside the budget/tick form', () => {
    renderPanel({ assessmentAutonomy: 'ask' });
    expect(screen.getByTestId('wisp-settings-autonomy').contains(screen.getByTestId('wisp-settings-save'))).toBe(false);
  });

  it('choosing Record only autosaves through runAction with a toast, and the store follows', async () => {
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { fireEvent.click(radio('record_only')); });
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(h.fetchWithAuth).toHaveBeenCalledWith(`/wisp/grants/${G}/settings`, expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ assessmentAutonomy: 'record_only' }),
    }));
    const action = h.runAction.mock.calls[0]![0] as { successMessage?: string; errorFallback?: string };
    expect(action.successMessage).toBe('Saved. Applies from the next check.');
    expect(action.errorFallback).toBe("Couldn't change how far Wisp may act");
    expect(h.updateWisp).toHaveBeenCalledWith({ assessmentAutonomy: 'record_only' });
    // The store's new level is what the control now shows.
    expect(radio('record_only')).toBeChecked();
    expect(radio('ask')).not.toBeChecked();
  });

  it('choosing the level already in force sends nothing', async () => {
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { fireEvent.click(radio('ask')); });
    expect(h.fetchWithAuth).not.toHaveBeenCalled();
  });

  it.each(['act_within_policy', 'full_auto', 'bogus'])('a level that is not selectable (%s) is never submitted, even when asked directly', async (level) => {
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { await settings.setAssessmentAutonomy(level as never); });
    expect(h.runAction).not.toHaveBeenCalled();
    expect(h.fetchWithAuth).not.toHaveBeenCalled();
    expect(h.updateWisp).not.toHaveBeenCalled();
  });

  it('every choice is disabled while a save is in flight', async () => {
    let finish: (v: unknown) => void = () => {};
    h.runAction.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { fireEvent.click(radio('record_only')); });
    expect(radio('record_only').disabled).toBe(true);
    expect(radio('ask').disabled).toBe(true);
    await act(async () => { finish({}); });
    expect(radio('record_only').disabled).toBe(false);
  });

  it('a failed save toasts once, leaves the store alone, and keeps the old choice', async () => {
    h.runAction.mockRejectedValueOnce(new Error('network'));
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { fireEvent.click(radio('record_only')); });
    expect(h.showToast).toHaveBeenCalledTimes(1);
    expect(h.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: "Couldn't change how far Wisp may act" }));
    expect(h.updateWisp).not.toHaveBeenCalled();
    expect(radio('ask')).toBeChecked();
    expect(radio('record_only')).not.toBeChecked();
  });

  it('a server refusal (403: only the grantor may change it) is toasted by runAction alone and keeps the old choice', async () => {
    h.runAction.mockRejectedValueOnce(Object.assign(new ActionError('forbidden', 403), { status: 403 }));
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { fireEvent.click(radio('record_only')); });
    expect(h.showToast).not.toHaveBeenCalled();
    expect(h.updateWisp).not.toHaveBeenCalled();
    expect(radio('ask')).toBeChecked();
  });

  it('a 401 is silent: the auth redirect handles it', async () => {
    h.runAction.mockRejectedValueOnce(Object.assign(new ActionError('unauthorized', 401), { status: 401 }));
    renderPanel({ assessmentAutonomy: 'ask' });
    await act(async () => { fireEvent.click(radio('record_only')); });
    expect(h.showToast).not.toHaveBeenCalled();
    expect(h.updateWisp).not.toHaveBeenCalled();
  });

  describe('the acting level (W03b): offered only when the server says so', () => {
    const LISTED = { assessmentAutonomySelectable: ['record_only', 'ask', 'act_within_policy'] as never };

    it('not listed: visible, not selectable, and says why in a sentence (never a raw key)', () => {
      renderPanel({ assessmentAutonomy: 'ask' });
      expect(radio('act_within_policy').disabled).toBe(true);
      const why = screen.getByTestId('wisp-autonomy-act_within_policy-unavailable');
      expect(why).toHaveTextContent('Not switched on for this organization yet.');
      expect(why.textContent).not.toMatch(/wisp\.settings|act_within_policy/);
    });

    it('listed: selectable, with its own help sentence and no "not switched on" note', () => {
      renderPanel({ assessmentAutonomy: 'ask', ...LISTED });
      expect(radio('act_within_policy').disabled).toBe(false);
      expect(screen.queryByTestId('wisp-autonomy-act_within_policy-unavailable')).toBeNull();
      expect(screen.getByTestId('wisp-autonomy-act_within_policy-help')).toBeInTheDocument();
    });

    it('Full auto stays unselectable even if a server lists it', () => {
      renderPanel({ assessmentAutonomy: 'ask', assessmentAutonomySelectable: ['record_only', 'ask', 'act_within_policy', 'full_auto'] as never });
      expect(radio('full_auto').disabled).toBe(true);
      expect(screen.getByTestId('wisp-autonomy-full_auto-unavailable')).toBeInTheDocument();
    });

    it('asked for directly while not listed, nothing opens and nothing is sent', async () => {
      renderPanel({ assessmentAutonomy: 'ask' });
      await act(async () => { await settings.setAssessmentAutonomy('act_within_policy'); });
      expect(h.modal?.open ?? false).toBe(false);
      expect(h.fetchWithAuth).not.toHaveBeenCalled();
      expect(h.runAction).not.toHaveBeenCalled();
    });

    it('raising to it sends nothing at once: it opens the step-up refresh for the level, asked for at the moment of the action', async () => {
      renderPanel({ assessmentAutonomy: 'ask', ...LISTED });
      await act(async () => { fireEvent.click(radio('act_within_policy')); });
      expect(h.fetchWithAuth).not.toHaveBeenCalled();
      expect(h.runAction).not.toHaveBeenCalled();
      expect(h.modal).toMatchObject({ open: true, refresh: { grantId: G, assessmentAutonomy: 'act_within_policy' } });
      // The radio does not move until the server has committed the raise.
      expect(radio('ask')).toBeChecked();
    });

    it('closing the step-up without confirming leaves the level where it was', async () => {
      renderPanel({ assessmentAutonomy: 'ask', ...LISTED });
      await act(async () => { fireEvent.click(radio('act_within_policy')); });
      await act(async () => { (h.modal as unknown as { onClose: () => void }).onClose(); });
      expect(h.modal?.open).toBe(false);
      expect(radio('ask')).toBeChecked();
    });

    it('the level the thread read returns after the refresh is what the control shows (it survives a reload)', async () => {
      renderPanel({ assessmentAutonomy: 'ask', ...LISTED });
      await act(async () => { fireEvent.click(radio('act_within_policy')); });
      await act(async () => {
        h.modal!.onGranted({ ...wisp({ ...LISTED }), assessmentAutonomy: 'act_within_policy' });
      });
      expect(radio('act_within_policy')).toBeChecked();
      expect(h.updateWisp).toHaveBeenCalledWith(expect.objectContaining({ assessmentAutonomy: 'act_within_policy' }));
      expect(h.modal?.open).toBe(false);
    });

    it('lowering from it is the settings PATCH: no step-up, no modal', async () => {
      renderPanel({ assessmentAutonomy: 'act_within_policy', ...LISTED });
      await act(async () => { fireEvent.click(radio('ask')); });
      expect(h.modal?.open ?? false).toBe(false);
      expect(h.fetchWithAuth).toHaveBeenCalledWith(`/wisp/grants/${G}/settings`, expect.objectContaining({
        method: 'PATCH', body: JSON.stringify({ assessmentAutonomy: 'ask' }),
      }));
      expect(h.updateWisp).toHaveBeenCalledWith({ assessmentAutonomy: 'ask' });
    });

    it('lowering still works when the server no longer lists it (switched off while it was on)', async () => {
      renderPanel({ assessmentAutonomy: 'act_within_policy' });
      expect(radio('act_within_policy')).toBeChecked();
      expect(radio('ask').disabled).toBe(false);
      await act(async () => { fireEvent.click(radio('record_only')); });
      expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
    });
  });
});
