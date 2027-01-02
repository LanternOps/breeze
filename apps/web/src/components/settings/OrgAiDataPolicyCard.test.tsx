import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }) }));
const runAction = vi.hoisted(() => vi.fn());
vi.mock('@/lib/runAction', async () => {
  const actual = await vi.importActual<typeof import('@/lib/runAction')>('@/lib/runAction');
  return { ...actual, runAction };
});
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
const handleSessionExpired = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({
  fetchWithAuth, handleSessionExpired, registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
}));

import OrgAiDataPolicyCard from './OrgAiDataPolicyCard';
import { ActionError } from '@/lib/runAction';

const resolved = {
  deviceFileReadLevel: 'no_user_profiles',
  toolOutputRetentionDays: 30,
  transcriptRetentionDays: 365,
  source: { deviceFileReadLevel: 'partner', toolOutputRetentionDays: 'default', transcriptRetentionDays: 'partner' },
};
// effective differs from ceiling: the org stored a tighter level than the partner ceiling.
const effectiveOff = {
  deviceFileReadLevel: 'off',
  toolOutputRetentionDays: 30,
  transcriptRetentionDays: 365,
  source: { deviceFileReadLevel: 'org', toolOutputRetentionDays: 'default', transcriptRetentionDays: 'partner' },
};
let currentPolicy: Record<string, unknown> | null = null;
let currentEffective: Record<string, unknown> = resolved;
const getResponse = () => ({ ok: true, json: async () => ({ policy: currentPolicy, effective: currentEffective, ceiling: resolved }) });

beforeEach(() => {
  vi.clearAllMocks();
  currentPolicy = null;
  currentEffective = resolved;
  fetchWithAuth.mockImplementation(async () => getResponse());
  runAction.mockImplementation(async (opts: { request: () => Promise<unknown> }) => { await opts.request(); return {}; });
});

const puts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT');
const putBody = (n = 0) => JSON.parse((puts()[n]![1] as { body: string }).body);
const save = () => screen.getByTestId('org-ai-data-policy-save');
const discard = () => screen.getByTestId('org-ai-data-policy-discard');
const idle = () => waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'true'));

describe('OrgAiDataPolicyCard', () => {
  it('shows the inherited level with its source and disables options above the ceiling', async () => {
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    await waitFor(() => expect(screen.getByTestId('org-ai-data-policy-card')).toBeInTheDocument());
    expect(fetchWithAuth).toHaveBeenCalledWith('/ai/data-policy?orgId=org-1');
    expect(screen.getByTestId('org-ai-data-policy-level-inherit')).toHaveTextContent(/partner/i);
    expect(screen.getByTestId('org-ai-data-policy-level-any_with_approval')).toBeDisabled();
    expect(screen.getByTestId('org-ai-data-policy-level-off')).not.toBeDisabled();
  });

  it('labels Inherit with the partner ceiling, not the org-stored effective value', async () => {
    currentPolicy = { deviceFileReadLevel: 'off', toolOutputRetentionDays: null };
    currentEffective = effectiveOff;
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    const inherit = await screen.findByTestId('org-ai-data-policy-level-inherit');
    expect(inherit).toHaveTextContent('aiDataPolicy.levels.no_user_profiles.label');
    expect(inherit).toHaveTextContent('aiDataPolicy.sourcePartner');
    expect(inherit).not.toHaveTextContent('aiDataPolicy.sourceOrg');
  });

  it('keeps what was typed after a rejected save, and sends it again', async () => {
    currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: 10 };
    runAction.mockRejectedValueOnce(new ActionError('above ceiling', 422));
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    const input = (await screen.findByTestId('org-ai-data-policy-retention')) as HTMLInputElement;
    expect(input.value).toBe('10');
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.click(save());
    await waitFor(() => expect(runAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(save()).not.toHaveAttribute('aria-disabled', 'true'));
    expect(input.value).toBe('20');
    fireEvent.click(save());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(putBody()).toEqual({ toolOutputRetentionDays: 20 });
  });

  it('a choice is a draft: it is sent by Save, not by looking through the choices', async () => {
    const onDirty = vi.fn();
    render(<OrgAiDataPolicyCard orgId="org-1" onDirty={onDirty} />);
    const off = await screen.findByTestId('org-ai-data-policy-level-off');
    // An arrow key on a radio group fires a change at each step.
    fireEvent.click(screen.getByTestId('org-ai-data-policy-level-no_user_profiles'));
    fireEvent.click(off);
    expect(off).toBeChecked();
    expect(onDirty).toHaveBeenLastCalledWith(true);
    expect(runAction).not.toHaveBeenCalled();
    save().focus();
    fireEvent.click(save());
    fireEvent.click(save());
    await waitFor(() => expect(runAction).toHaveBeenCalledTimes(1));
    // A disabled button gives the focus away in a browser.
    expect(save()).toBeEnabled();
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
    await idle();
    expect(save()).toHaveFocus();
    expect(puts()).toHaveLength(1);
    expect(fetchWithAuth).toHaveBeenCalledWith('/ai/data-policy?orgId=org-1', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ deviceFileReadLevel: 'off' }),
    }));
  });

  it('Discard brings the saved values back and sends nothing', async () => {
    currentPolicy = { deviceFileReadLevel: 'off', toolOutputRetentionDays: 10, transcriptRetentionDays: null };
    const onDirty = vi.fn();
    render(<OrgAiDataPolicyCard orgId="org-1" onDirty={onDirty} />);
    fireEvent.click(await screen.findByTestId('org-ai-data-policy-level-no_user_profiles'));
    fireEvent.change(screen.getByTestId('org-ai-data-policy-retention'), { target: { value: '60' } });
    fireEvent.change(screen.getByTestId('org-ai-data-policy-transcript-retention'), { target: { value: '90' } });
    fireEvent.click(save());
    expect(screen.getByRole('alert')).toBeInTheDocument();
    discard().focus();
    fireEvent.click(discard());
    expect(screen.getByTestId('org-ai-data-policy-level-off')).toBeChecked();
    expect(screen.getByTestId('org-ai-data-policy-retention')).toHaveValue(10);
    expect(screen.getByTestId('org-ai-data-policy-transcript-retention')).toHaveValue(null);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onDirty).toHaveBeenLastCalledWith(false);
    expect(discard()).toHaveAttribute('aria-disabled', 'true');
    expect(discard()).toHaveFocus();
    fireEvent.click(save());
    expect(runAction).not.toHaveBeenCalled();
  });

  it('one Save sends everything that was changed, and only that', async () => {
    currentPolicy = { deviceFileReadLevel: 'off', toolOutputRetentionDays: 10, transcriptRetentionDays: 90 };
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    fireEvent.click((await screen.findByTestId('org-ai-data-policy-level-inherit')).closest('label')!);
    fireEvent.change(screen.getByTestId('org-ai-data-policy-retention'), { target: { value: '20' } });
    fireEvent.click(save());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(putBody()).toEqual({ deviceFileReadLevel: null, toolOutputRetentionDays: 20 });
  });

  it('shows what was saved when the policy cannot be read again', async () => {
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('org-ai-data-policy-level-off'));
    fetchWithAuth.mockImplementation(async (_url: string, init?: { method?: string }) => ({ ok: init?.method === 'PUT', status: 500, json: async () => ({}) }));
    fireEvent.click(save());
    await idle();
    expect(screen.getByTestId('org-ai-data-policy-level-off')).toBeChecked();
  });

  it('a draft does not follow to another organization, nor does a late answer', async () => {
    const answers: Record<string, () => void> = {};
    fetchWithAuth.mockImplementation((url: string) => new Promise((resolve) => {
      const org = url.split('orgId=')[1]!;
      answers[org] = () => resolve({ ok: true, json: async () => ({ policy: { deviceFileReadLevel: org === 'org-1' ? 'off' : null, toolOutputRetentionDays: null }, effective: resolved, ceiling: resolved }) });
    }));
    const { rerender } = render(<OrgAiDataPolicyCard orgId="org-0" />);
    await waitFor(() => expect(answers['org-0']).toBeDefined());
    answers['org-0']!();
    fireEvent.click(await screen.findByTestId('org-ai-data-policy-level-no_user_profiles'));
    rerender(<OrgAiDataPolicyCard orgId="org-1" />);
    rerender(<OrgAiDataPolicyCard orgId="org-2" />);
    await waitFor(() => expect(answers['org-2']).toBeDefined());
    answers['org-2']!();
    const own = await screen.findByTestId('org-ai-data-policy-level-no_user_profiles');
    expect(own).not.toBeChecked();
    answers['org-1']?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('org-ai-data-policy-level-off')).not.toBeChecked();
  });

  it.each([
    ['above the ceiling', '60', 'aiDataPolicy.retentionAboveCeiling'],
    ['of no days', '0', 'aiDataPolicy.invalidDays'],
    ['that is a fraction', '1.5', 'aiDataPolicy.invalidDays'],
  ])('refuses a retention %s: no PUT, the field has the focus and its reason', async (_what, value, reason) => {
    currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: 10 };
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    const input = await screen.findByTestId('org-ai-data-policy-retention');
    fireEvent.change(input, { target: { value } });
    fireEvent.click(save());
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleName('aiDataPolicy.retentionLabel');
    expect(input.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!.textContent).join(' ')).toContain(reason);
    expect(screen.getByRole('alert').textContent).toContain(reason);
    expect(puts()).toHaveLength(0);
    fireEvent.change(input, { target: { value: '20' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['toolOutputRetentionDays', 'aiDataPolicy.retentionAboveCeiling'],
    ['transcriptRetentionDays', 'aiDataPolicy.transcriptAboveCeiling'],
    ['deviceFileReadLevel', 'aiDataPolicy.aboveCeilingLevel'],
  ])('translates a server 422 above_partner_ceiling (%s) instead of toasting the raw token', async (field, key) => {
    const actual = await vi.importActual<typeof import('@/lib/runAction')>('@/lib/runAction');
    runAction.mockImplementation(actual.runAction);
    currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: 10 };
    fetchWithAuth.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === 'PUT'
        ? { ok: false, status: 422, json: async () => ({ error: 'above_partner_ceiling', field }) }
        : getResponse());
    render(<OrgAiDataPolicyCard orgId="org-1" />);
    if (field === 'deviceFileReadLevel') {
      fireEvent.click(await screen.findByTestId('org-ai-data-policy-level-off'));
    } else {
      const input = await screen.findByTestId(field === 'transcriptRetentionDays' ? 'org-ai-data-policy-transcript-retention' : 'org-ai-data-policy-retention');
      fireEvent.change(input, { target: { value: '20' } });
    }
    fireEvent.click(save());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const messages = showToast.mock.calls.map(([a]) => (a as { message: string }).message);
    expect(messages.some((m) => m.startsWith(key))).toBe(true);
    expect(messages.join(' ')).not.toContain('above_partner_ceiling');
  });

  describe('technician transcript retention (#4342 W4)', () => {
    const PREVIEW = '/ai/data-policy/transcript-retention-preview';
    const previewUrls = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(PREVIEW));
    beforeEach(() => {
      fetchWithAuth.mockImplementation(async (url: string) =>
        String(url).startsWith(PREVIEW)
          ? { ok: true, json: async () => ({ eligible: 4, capped: false, enforced: false }) }
          : getResponse());
    });

    it('renders the transcript field beside the tool-output field, inheriting the partner window', async () => {
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const input = (await screen.findByTestId('org-ai-data-policy-transcript-retention')) as HTMLInputElement;
      expect(screen.getByTestId('org-ai-data-policy-retention')).toBeInTheDocument();
      expect(input.value).toBe('');
      expect(input.placeholder).toContain('aiDataPolicy.retentionInherit');
      expect(input.placeholder).toContain('365');
      expect(input.max).toBe('365');
      // Scope, the audit carve-out, and the link to the client-AI window.
      expect(screen.getByTestId('org-ai-data-policy-transcript-audit-note')).toHaveTextContent('aiDataPolicy.transcriptAuditNote');
      expect(screen.getByTestId('org-ai-data-policy-transcript-client-link')).toHaveAttribute('href', '/ai-for-office#policy/org-1');
    });

    it('previews the inherited window on load, then the typed window after the debounce', async () => {
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const preview = await screen.findByTestId('org-ai-data-policy-transcript-preview');
      await waitFor(() => expect(preview).toHaveTextContent('transcriptRetention.preview.orgPending'));
      expect(previewUrls()).toEqual([`${PREVIEW}?orgId=org-1&days=365`]);
      fireEvent.change(screen.getByTestId('org-ai-data-policy-transcript-retention'), { target: { value: '90' } });
      await waitFor(() => expect(previewUrls()).toEqual([`${PREVIEW}?orgId=org-1&days=365`, `${PREVIEW}?orgId=org-1&days=90`]));
    });

    it('previews the window in force when untouched and the partner ceiling when cleared', async () => {
      currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: null, transcriptRetentionDays: 90 };
      currentEffective = { ...resolved, transcriptRetentionDays: 90, source: { ...resolved.source, transcriptRetentionDays: 'org' } };
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      await waitFor(() => expect(previewUrls()).toEqual([`${PREVIEW}?orgId=org-1&days=90`]));
      fireEvent.change(screen.getByTestId('org-ai-data-policy-transcript-retention'), { target: { value: '' } });
      await waitFor(() => expect(previewUrls()).toEqual([`${PREVIEW}?orgId=org-1&days=90`, `${PREVIEW}?orgId=org-1&days=365`]));
    });

    it('shows no preview for a typed window above the partner ceiling', async () => {
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      await waitFor(() => expect(previewUrls()).toHaveLength(1));
      fireEvent.change(screen.getByTestId('org-ai-data-policy-transcript-retention'), { target: { value: '400' } });
      expect(screen.queryByTestId('org-ai-data-policy-transcript-preview')).toBeNull();
      await new Promise((r) => setTimeout(r, 600));
      expect(previewUrls()).toHaveLength(1);
    });

    it('refuses an unparseable number instead of clearing the override', async () => {
      currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: null, transcriptRetentionDays: null };
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const input = (await screen.findByTestId('org-ai-data-policy-transcript-retention')) as HTMLInputElement;
      // A browser reports partial input such as "1e" as value "" with validity.badInput.
      Object.defineProperty(input, 'validity', { configurable: true, value: { badInput: true } });
      fireEvent.change(input, { target: { value: '5' } });
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.click(save());
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('aiDataPolicy.invalidDays'));
      expect(input).toHaveFocus();
      expect(runAction).not.toHaveBeenCalled();
      // The browser keeps showing "1e": Discard has to draw the field anew.
      fireEvent.click(discard());
      expect(screen.getByTestId('org-ai-data-policy-transcript-retention')).not.toBe(input);
      expect(discard()).toHaveAttribute('aria-disabled', 'true');
    });

    it('reads text that is no number also when the value stays empty, and forgets it when it is removed', async () => {
      currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: 90, transcriptRetentionDays: null };
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const input = (await screen.findByTestId('org-ai-data-policy-retention')) as HTMLInputElement;
      let badInput = false;
      Object.defineProperty(input, 'validity', { configurable: true, get: () => ({ badInput }) });
      fireEvent.change(input, { target: { value: '' } });
      // "e" in an empty field: the browser sends `input`, but the value is '' as before.
      badInput = true;
      fireEvent.input(input);
      fireEvent.click(save());
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('aiDataPolicy.invalidDays'));
      expect(runAction).not.toHaveBeenCalled();
      badInput = false;
      fireEvent.input(input);
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(save());
      await waitFor(() => expect(runAction).toHaveBeenCalledTimes(1));
      expect(putBody()).toEqual({ toolOutputRetentionDays: null });
    });

    it('names what a cleared tool output field inherits, not the own value', async () => {
      currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: 10, transcriptRetentionDays: null };
      currentEffective = { ...resolved, toolOutputRetentionDays: 10, source: { ...resolved.source, toolOutputRetentionDays: 'org' } };
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const input = (await screen.findByTestId('org-ai-data-policy-retention')) as HTMLInputElement;
      fireEvent.change(input, { target: { value: '' } });
      expect(input.placeholder).not.toContain('"value":10');
      expect(input.placeholder).not.toContain('sourceOrg');
    });

    it('does not preview an out-of-range window', async () => {
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      await waitFor(() => expect(previewUrls()).toHaveLength(1));
      fireEvent.change(await screen.findByTestId('org-ai-data-policy-transcript-retention'), { target: { value: '0' } });
      await new Promise((r) => setTimeout(r, 600));
      expect(previewUrls()).toHaveLength(1);
      expect(screen.queryByTestId('org-ai-data-policy-transcript-preview')).toBeNull();
    });

    it('saves transcriptRetentionDays through runAction, and blank sends null', async () => {
      currentPolicy = { deviceFileReadLevel: null, toolOutputRetentionDays: null, transcriptRetentionDays: 200 };
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const input = await screen.findByTestId('org-ai-data-policy-transcript-retention');
      fireEvent.change(input, { target: { value: '90' } });
      fireEvent.blur(input);
      expect(runAction).not.toHaveBeenCalled();
      currentPolicy = { ...currentPolicy, transcriptRetentionDays: 90 };
      fireEvent.click(save());
      await waitFor(() => expect(puts()).toHaveLength(1));
      expect(putBody()).toEqual({ transcriptRetentionDays: 90 });
      await idle();
      await waitFor(() => expect(input).toBeEnabled());
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.click(save());
      await waitFor(() => expect(puts()).toHaveLength(2));
      expect(putBody(1)).toEqual({ transcriptRetentionDays: null });
    });

    it('refuses a transcript window above the partner ceiling client-side', async () => {
      render(<OrgAiDataPolicyCard orgId="org-1" />);
      const input = await screen.findByTestId('org-ai-data-policy-transcript-retention');
      fireEvent.change(input, { target: { value: '400' } });
      fireEvent.click(save());
      await waitFor(() => expect(input).toHaveFocus());
      expect(screen.getByRole('alert')).toHaveTextContent('aiDataPolicy.transcriptAboveCeiling');
      expect(runAction).not.toHaveBeenCalled();
    });
  });
});
