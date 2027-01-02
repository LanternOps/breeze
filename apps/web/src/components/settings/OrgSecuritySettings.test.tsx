import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../lib/i18n';

import OrgSecuritySettings from './OrgSecuritySettings';
import { fetchWithAuth } from '../../stores/auth';

// The header switcher sits on a DIFFERENT org than the one the settings page
// is editing (`/settings/organizations/<orgId>#security`): nothing here may
// read it.
const { SWITCHER_ORG, PAGE_ORG } = vi.hoisted(() => ({
  SWITCHER_ORG: 'org-switcher',
  PAGE_ORG: 'org-page',
}));

vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn(),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: () => ({ currentOrgId: SWITCHER_ORG }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

describe('OrgSecuritySettings: session timeout ceiling (#6111)', () => {
  it('allows up to 720 and clamps a value over the ceiling, stored or typed', () => {
    const onSave = vi.fn();
    const { container } = render(
      <OrgSecuritySettings orgId={PAGE_ORG} security={{ sessionTimeout: 1440 }} onSave={onSave} />,
    );
    const input = container.querySelector('input[type="number"][max="720"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('720');
    fireEvent.change(input, { target: { value: '900' } });
    fireEvent.click(screen.getByRole('button', { name: /^save security$/i }));
    expect(onSave).toHaveBeenCalledWith({ sessionTimeout: 720 });
  });

  it('removes the stored timeout when the input is cleared, and never submits 0', async () => {
    const onSave = vi.fn();
    const { container } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={{ sessionTimeout: 30 }} onSave={onSave} />);
    const input = container.querySelector('input[type="number"][max="720"]') as HTMLInputElement;
    for (const value of ['', '0']) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: /^save security$/i }));
      expect(onSave).toHaveBeenLastCalledWith({ sessionTimeout: null });
      await act(async () => {});
    }
  });
});

describe('OrgSecuritySettings: saves only what was edited', () => {
  const stored = { minLength: 12, maxSessions: 4, ipAllowlist: '10.0.0.0/8' };
  const field = (value: string) => screen.getByDisplayValue(value);
  const button = () => screen.getByRole('button', { name: /^save security$/i });

  it('has nothing to save until a field is edited, then sends that field alone', async () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={stored} onSave={onSave} />);
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(field('12'), { target: { value: '16' } });
    // Another person stored this one since the page was opened.
    rerender(<OrgSecuritySettings orgId={PAGE_ORG} security={{ ...stored, maxSessions: 7 }} onSave={onSave} />);
    expect(field('7')).toBeInTheDocument();
    fireEvent.click(button());
    expect(onSave).toHaveBeenCalledWith({ minLength: 16 });
    await waitFor(() => expect(button()).toHaveAttribute('aria-disabled', 'true'));
  });

  it('shows a field that is not stored as the server applies it, and a locked one as the partner set it', () => {
    const box = (name: RegExp) => screen.getByRole('checkbox', { name });
    const { rerender } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={{}} onSave={vi.fn()} />);
    // Nothing stored: MFA is not required, and both methods are allowed.
    expect(screen.getAllByRole('checkbox').map((el) => (el as HTMLInputElement).checked)).toEqual([false, true, true]);
    expect(box(/sms/i)).toBeChecked();

    rerender(
      <OrgSecuritySettings
        orgId={PAGE_ORG} security={{}} onSave={vi.fn()}
        locked={['security.requireMfa', 'security.allowedMethods']}
        effective={{ requireMfa: true, allowedMethods: { totp: true, sms: false } }}
      />,
    );
    expect(screen.getAllByRole('checkbox').map((el) => (el as HTMLInputElement).checked)).toEqual([true, true, false]);
  });

  it('locks both sign-in methods when the partner sets them, and shows one it does not name as allowed', () => {
    const onDirty = vi.fn();
    const onSave = vi.fn();
    render(
      <OrgSecuritySettings
        orgId={PAGE_ORG} security={{ minLength: 12, allowedMethods: { totp: false, sms: true } }} onDirty={onDirty} onSave={onSave}
        locked={['security.allowedMethods']}
        effective={{ allowedMethods: { sms: false } }}
      />,
    );
    const totp = screen.getByRole('checkbox', { name: /authenticator/i });
    const sms = screen.getByRole('checkbox', { name: /sms/i });
    expect(totp).toBeDisabled();
    expect(sms).toBeDisabled();
    expect(totp).toBeChecked();
    expect(sms).not.toBeChecked();
    expect(screen.getAllByText(i18n.t('settings:orgSecuritySettings.managedByPartner'))).toHaveLength(1);

    fireEvent.change(field('12'), { target: { value: '16' } });
    fireEvent.click(button());
    expect(onSave).toHaveBeenCalledWith({ minLength: 16 });
  });

  it('leaves out a field that the partner locked after it was edited', async () => {
    const onSave = vi.fn(async () => true);
    const { rerender } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={stored} onSave={onSave} />);
    fireEvent.click(screen.getByRole('checkbox', { name: /sms/i }));
    fireEvent.change(field('4'), { target: { value: '9' } });
    fireEvent.change(field('12'), { target: { value: '16' } });
    rerender(
      <OrgSecuritySettings
        orgId={PAGE_ORG} security={stored} onSave={onSave}
        locked={['security.allowedMethods', 'security.maxSessions']}
        effective={{ allowedMethods: { totp: true, sms: true }, maxSessions: 2 }}
      />,
    );
    fireEvent.click(button());
    expect(onSave).toHaveBeenCalledWith({ minLength: 16 });
    await waitFor(() => expect(button()).toHaveAttribute('aria-disabled', 'true'));
  });

  it('reports an edit and a save of the certificate policy apart from the rest of the card', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) } as unknown as Response);
    const on = { onDirty: vi.fn(), onMtlsDirty: vi.fn(), onMtlsSaving: vi.fn(), onMtlsSaved: vi.fn() };
    render(<OrgSecuritySettings orgId={PAGE_ORG} mtls={{ certLifetimeDays: 77 }} onSave={vi.fn()} {...on} />);
    fireEvent.change(field('77'), { target: { value: '78' } });
    expect(on.onMtlsDirty).toHaveBeenCalledTimes(1);
    expect(on.onDirty).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /mtls/i }));
    expect(on.onMtlsSaving).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(on.onMtlsSaved).toHaveBeenCalledTimes(1));
  });

  it('keeps a field that was edited while the save ran', async () => {
    let finish!: (ok: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    render(<OrgSecuritySettings orgId={PAGE_ORG} security={stored} onSave={onSave} />);
    fireEvent.change(field('12'), { target: { value: '16' } });
    fireEvent.click(button());
    fireEvent.change(field('4'), { target: { value: '9' } });
    finish(true);
    await waitFor(() => expect(button()).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(button());
    expect(onSave).toHaveBeenLastCalledWith({ maxSessions: 9 });
  });
});

describe('OrgSecuritySettings: mTLS policy org scoping', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ success: true }),
    } as unknown as Response);
  });

  // Pre-release sweep (v0.118.2 → main): the mTLS form shows the PAGE org's
  // policy (handed in via `mtls`) but saved it to the switcher's org.
  it('saves the mTLS policy to the org it is given, never the header switcher org', async () => {
    render(
      <OrgSecuritySettings
        orgId={PAGE_ORG}
        mtls={{ certLifetimeDays: 30, expiredCertPolicy: 'quarantine' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /save mtls/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/agents/org/${PAGE_ORG}/settings/mtls`);
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ certLifetimeDays: 30, expiredCertPolicy: 'quarantine' });
    expect(String(url)).not.toContain(SWITCHER_ORG);
  });

  // The page re-posts the whole settings blob on its section saves, so it must
  // hear about this own-route write or its next save reverts it.
  it('reports a successful mTLS save to the page, and a failed one not at all', async () => {
    const onMtlsSaved = vi.fn();
    const { unmount } = render(<OrgSecuritySettings orgId={PAGE_ORG} onMtlsSaved={onMtlsSaved} />);
    fireEvent.click(screen.getByRole('button', { name: /save mtls/i }));
    await waitFor(() => expect(onMtlsSaved).toHaveBeenCalledTimes(1));
    unmount();

    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: vi.fn().mockResolvedValue({ error: 'nope' }),
    } as unknown as Response);
    const onFailedSave = vi.fn();
    render(<OrgSecuritySettings orgId={PAGE_ORG} onMtlsSaved={onFailedSave} />);
    fireEvent.click(screen.getByRole('button', { name: /save mtls/i }));
    await screen.findByText('nope');
    expect(onFailedSave).not.toHaveBeenCalled();
  });
});

describe('OrgSecuritySettings: limits nobody set', () => {
  const button = () => screen.getByRole('button', { name: /^save security$/i });
  const limits = (container: HTMLElement) =>
    ['32', '365', '720', '10'].map((max) => container.querySelector(`input[type="number"][max="${max}"]`) as HTMLInputElement);

  it('shows "Not set" where nothing is stored, and saves only the limit that was typed', () => {
    const onSave = vi.fn();
    const { container } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={{}} onSave={onSave} />);
    for (const input of limits(container)) {
      expect(input.value).toBe('');
      expect(input.placeholder).toBe('Not set');
    }
    const complexity = container.querySelector('select') as HTMLSelectElement;
    expect(complexity.value).toBe('');
    expect(complexity.selectedOptions[0]!.textContent).toBe('Not set');

    fireEvent.change(limits(container)[0]!, { target: { value: '14' } });
    fireEvent.click(button());
    expect(onSave).toHaveBeenCalledWith({ minLength: 14 });
  });

  it('removes a stored limit whose input is emptied, and never saves it as 0', () => {
    const stored = { minLength: 14, expirationDays: 60, sessionTimeout: 30, maxSessions: 4 };
    for (const [index, field] of Object.keys(stored).entries()) {
      const onSave = vi.fn();
      const { container, unmount } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={stored} onSave={onSave} />);
      fireEvent.change(limits(container)[index]!, { target: { value: '' } });
      fireEvent.click(button());
      expect(onSave).toHaveBeenCalledWith({ [field]: null });
      unmount();
    }
  });

  it('puts a stored complexity back to "Not set" by removing it', () => {
    const onSave = vi.fn();
    const { container } = render(<OrgSecuritySettings orgId={PAGE_ORG} security={{ complexity: 'strict' }} onSave={onSave} />);
    fireEvent.change(container.querySelector('select')!, { target: { value: '' } });
    fireEvent.click(button());
    expect(onSave).toHaveBeenCalledWith({ complexity: null });
  });

  it('still shows the value the partner enforces', () => {
    const { container } = render(
      <OrgSecuritySettings
        orgId={PAGE_ORG} security={{}} onSave={vi.fn()}
        locked={['security.minLength', 'security.sessionTimeout']}
        effective={{ minLength: 16, sessionTimeout: 45 }}
      />,
    );
    expect(limits(container).map((input) => input.value)).toEqual(['16', '', '45', '']);
    expect(screen.getAllByText('Managed by partner')).toHaveLength(2);
  });

  it('tells the page when a value was put back, for the limits and for the certificate policy', () => {
    const onDirty = vi.fn();
    const onMtlsDirty = vi.fn();
    const { container } = render(
      <OrgSecuritySettings orgId={PAGE_ORG} security={{ minLength: 12 }} onDirty={onDirty} onMtlsDirty={onMtlsDirty} onSave={vi.fn()} />,
    );
    expect(onDirty).not.toHaveBeenCalled();
    const minLength = limits(container)[0]!;
    fireEvent.change(minLength, { target: { value: '14' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(minLength, { target: { value: '12' } });
    expect(onDirty).toHaveBeenLastCalledWith(false);

    const policy = container.querySelectorAll('select')[1]!;
    fireEvent.change(policy, { target: { value: 'quarantine' } });
    expect(onMtlsDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(policy, { target: { value: 'auto_reissue' } });
    expect(onMtlsDirty).toHaveBeenLastCalledWith(false);
  });
});

describe('OrgSecuritySettings: with a screen reader and the keyboard', () => {
  it('names every field by the label beside it, and keeps "Not set" as the sample text', () => {
    render(<OrgSecuritySettings orgId={PAGE_ORG} security={{}} onSave={vi.fn()} />);
    const limits = ['Minimum length', 'Expiration (days)', 'Timeout (minutes)', 'Max sessions'];
    for (const name of limits) expect(screen.getByLabelText(name, { selector: 'input' })).toHaveAttribute('placeholder', 'Not set');
    expect(screen.getAllByRole('spinbutton', { name: /./ }).map((el) => (el as HTMLInputElement).labels?.[0]?.textContent))
      .toEqual([...limits, 'Lifetime (days)']);
    for (const name of ['Complexity', 'When a certificate expires']) expect(screen.getByLabelText(name, { selector: 'select' })).toBeInTheDocument();
    const allowlist = screen.getByLabelText('IP allowlist', { selector: 'textarea' });
    expect(allowlist).toHaveAccessibleDescription(/Leave blank to allow all IPs/);
  });

  it('keeps the focus on Save while and after it saves, and sends nothing without an edit', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => true);
    render(<OrgSecuritySettings orgId={PAGE_ORG} security={{ minLength: 12 }} onSave={onSave} />);
    const save = screen.getByRole('button', { name: /^save security$/i });
    await user.tab();
    expect(save).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSave).not.toHaveBeenCalled();

    await user.tab();
    expect(screen.getByLabelText('Minimum length')).toHaveFocus();
    await user.keyboard('4');
    await user.tab({ shift: true });
    await user.keyboard('{Enter}');
    expect(onSave).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(save).toHaveAttribute('aria-disabled', 'true'));
    expect(save).not.toHaveAttribute('disabled');
    expect(save).toHaveFocus();
  });

  it('reads out how the save of the certificate policy ended, and sends a second press nowhere', async () => {
    const user = userEvent.setup();
    let answer!: (response: unknown) => void;
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve as typeof answer; }));
    render(<OrgSecuritySettings orgId={PAGE_ORG} onSave={vi.fn()} />);
    // Both are in the page before their text comes.
    const alert = screen.getByRole('alert');
    const status = screen.getByRole('status');
    const save = screen.getByRole('button', { name: /save mtls/i });
    save.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveAttribute('disabled');
    answer({ ok: false, status: 400, json: async () => ({ error: 'nope' }) });
    await waitFor(() => expect(alert).toHaveTextContent('nope'));
    expect(save).toHaveFocus();
    await user.keyboard('{Enter}');
    answer({ ok: true, status: 200, json: async () => ({}) });
    await waitFor(() => expect(status).toHaveTextContent('mTLS settings saved successfully.'));
    expect(alert).toBeEmptyDOMElement();
    expect(save).toHaveFocus();
  });
});

describe('OrgSecuritySettings: the password fields', () => {
  it('stand beside each other only where each is wide enough to read', () => {
    render(<OrgSecuritySettings orgId={PAGE_ORG} onSave={vi.fn()} />);
    const grid = screen.getByLabelText('Complexity').closest('.grid')!;
    expect(grid).toContainElement(screen.getByLabelText('Expiration (days)'));
    expect(grid).toHaveClass('grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]');
    expect(grid).not.toHaveClass('md:grid-cols-3');
  });
});
