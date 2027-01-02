import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalAccessPolicyForm } from './PortalAccessPolicyForm';
import { makePolicyView } from './viewFixture';
import { useAuthStore } from '../../../stores/auth';
import type { PortalAccessPolicyView } from '@breeze/shared';
import type { PortalAccessPolicyDraft } from './types';

function renderForm(view: PortalAccessPolicyView, draft: PortalAccessPolicyDraft = {}, extra: Partial<Parameters<typeof PortalAccessPolicyForm>[0]> = {}) {
  const onChange = vi.fn();
  render(<PortalAccessPolicyForm view={view} draft={draft} onChange={onChange} {...extra} />);
  return onChange;
}

const radio = (id: string) => screen.getByTestId(id) as HTMLInputElement;

describe('PortalAccessPolicyForm for a person who may only read', () => {
  const signIn = (...grants: string[]) => useAuthStore.setState({
    user: { id: 'u-1', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
  });
  afterEach(() => useAuthStore.setState({ user: null }));
  const capabilities = { entra: true, google: true, selfRegistration: true };
  const fields = () => within(screen.getByTestId('portal-access-policy-form')).getAllByRole('radio')
    .concat(screen.getByTestId('portal-access-policy-session-hours'));

  it.each(['org', 'partner'] as const)('%s: locks every field without organizations:write, also when the view may be edited', (kind) => {
    signIn('organizations:read');
    renderForm(makePolicyView({ kind, capabilities, canEdit: true }));
    for (const field of fields()) expect(field).toBeDisabled();
    cleanup();
    signIn('organizations:read', 'organizations:write');
    renderForm(makePolicyView({ kind, capabilities, canEdit: true }));
    for (const field of fields().filter((f) => f.getAttribute('data-testid') !== 'portal-access-policy-password-sso_only')) expect(field).toBeEnabled();
  });

  it('leaves the sentence to the page of an organization, and says it for the partner', () => {
    signIn('organizations:read');
    renderForm(makePolicyView({ kind: 'org' }));
    expect(screen.queryByTestId('portal-access-policy-read-only')).toBeNull();
    cleanup();
    renderForm(makePolicyView({ kind: 'partner' }));
    expect(screen.getByTestId('portal-access-policy-read-only')).toBeInTheDocument();
  });
});

describe('PortalAccessPolicyForm', () => {
  it('shows the Password row with the inherited value and source, and the always-on invites row', () => {
    renderForm(makePolicyView());
    expect(radio('portal-access-policy-password-inherit').checked).toBe(true);
    expect(screen.getByText('Inherit — Allowed (Partner default)')).toBeInTheDocument();
    expect(screen.getByTestId('portal-access-policy-invites')).toHaveTextContent('Always on');
  });

  it('form hides Microsoft/Google/self-registration rows when capabilities are off', () => {
    renderForm(makePolicyView());
    expect(screen.queryByTestId('portal-access-policy-microsoft')).toBeNull();
    expect(screen.queryByTestId('portal-access-policy-google')).toBeNull();
    expect(screen.queryByTestId('portal-access-policy-self-registration')).toBeNull();
    expect(screen.queryByTestId('portal-access-policy-sso-new-person')).toBeNull();
  });

  it('shows each row once the deployment can run it', () => {
    renderForm(makePolicyView({ capabilities: { entra: true, google: true, selfRegistration: true } }));
    expect(screen.getByTestId('portal-access-policy-microsoft')).toBeInTheDocument();
    expect(screen.getByTestId('portal-access-policy-google')).toBeInTheDocument();
    expect(screen.getByTestId('portal-access-policy-self-registration')).toBeInTheDocument();
    expect(screen.getByTestId('portal-access-policy-sso-new-person')).toBeInTheDocument();
  });

  it('sso_only option is disabled with a hint while no SSO method is on', () => {
    renderForm(makePolicyView());
    expect(radio('portal-access-policy-password-sso_only').disabled).toBe(true);
    // No Google capability: the hint names Microsoft only (W7 ships dark).
    expect(screen.getByText('Available once Microsoft sign-in is turned on.')).toBeInTheDocument();
  });

  it('sso_only option is enabled once the draft turns an available SSO method on', () => {
    renderForm(makePolicyView({ capabilities: { entra: true }, entraTenantProven: true }), { entraEnabled: true });
    expect(radio('portal-access-policy-password-sso_only').disabled).toBe(false);
  });

  it('an inherited SSO method also enables sso_only', () => {
    renderForm(makePolicyView({ capabilities: { google: true }, inherited: { googleEnabled: true }, verifiedDomains: ['acme.example.com'] }));
    expect(radio('portal-access-policy-password-sso_only').disabled).toBe(false);
  });

  it('an inherited SSO method the deployment cannot run does not enable sso_only', () => {
    renderForm(makePolicyView({ inherited: { entraEnabled: true } }));
    expect(radio('portal-access-policy-password-sso_only').disabled).toBe(true);
  });

  it('shows the fallback notice', () => {
    renderForm(makePolicyView({ values: { passwordMode: 'sso_only' }, passwordModeFallback: true }));
    expect(screen.getByTestId('portal-access-policy-fallback')).toHaveTextContent(
      'Password sign-in is on because Microsoft sign-in is not enabled.',
    );
  });

  it('no fallback notice when the policy is not falling back', () => {
    renderForm(makePolicyView());
    expect(screen.queryByTestId('portal-access-policy-fallback')).toBeNull();
  });

  it('emits a draft with the changed field, and drops it when set back to the saved value', () => {
    const view = makePolicyView({ values: { passwordMode: 'allowed' } });
    const onChange = renderForm(view);
    fireEvent.click(radio('portal-access-policy-password-inherit'));
    expect(onChange).toHaveBeenLastCalledWith({ passwordMode: null });
    onChange.mockClear();
    fireEvent.click(radio('portal-access-policy-password-allowed'));
    // Already the saved value: the radio is checked and nothing changes.
    expect(onChange).not.toHaveBeenCalled();
  });

  it('read-only when canEdit is false', () => {
    renderForm(makePolicyView({ kind: 'partner', canEdit: false, capabilities: { entra: true } }));
    expect(screen.getByTestId('portal-access-policy-read-only')).toBeInTheDocument();
    expect(radio('portal-access-policy-password-allowed').disabled).toBe(true);
    expect(radio('portal-access-policy-microsoft-on').disabled).toBe(true);
  });

  it('partner view has no inherit radio and tags the Breeze default', () => {
    renderForm(makePolicyView({ kind: 'partner' }));
    expect(screen.queryByTestId('portal-access-policy-password-inherit')).toBeNull();
    expect(radio('portal-access-policy-password-allowed').checked).toBe(true);
    expect(screen.getByTestId('portal-access-policy-password-source')).toHaveTextContent('Breeze default');
  });

  it('shows Requests (n) only with pending requests and calls onShowRequests', () => {
    const onShowRequests = vi.fn();
    renderForm(makePolicyView(), {}, { pendingRequestCount: 3, onShowRequests });
    fireEvent.click(screen.getByTestId('portal-access-policy-requests'));
    expect(screen.getByTestId('portal-access-policy-requests')).toHaveTextContent('Requests (3)');
    expect(onShowRequests).toHaveBeenCalledTimes(1);
  });

  it('no Requests button without pending requests', () => {
    renderForm(makePolicyView(), {}, { pendingRequestCount: 0, onShowRequests: vi.fn() });
    expect(screen.queryByTestId('portal-access-policy-requests')).toBeNull();
  });

  it('shows a server field error under its row', () => {
    renderForm(makePolicyView(), {}, { fieldErrors: { passwordMode: 'Turn on Microsoft or Google sign-in first.' } });
    expect(screen.getByTestId('portal-access-policy-passwordMode-error')).toHaveTextContent('Turn on Microsoft or Google sign-in first.');
  });

  // W4 (#11381)
  it('session hours row hidden without an SSO capability and saves a number', () => {
    renderForm(makePolicyView());
    expect(screen.queryByTestId('portal-access-policy-session-hours')).toBeNull();
    cleanup();

    const view = makePolicyView({ capabilities: { entra: true }, inherited: { ssoSessionMaxHours: 12 } });
    const onChange = renderForm(view);
    const input = screen.getByTestId('portal-access-policy-session-hours') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.placeholder).toContain('12');
    fireEvent.change(input, { target: { value: '8' } });
    expect(onChange).toHaveBeenLastCalledWith({ ssoSessionMaxHours: 8 });
  });

  it('session hours: clearing inherits (null); out-of-range or fractional values stay out of the draft', () => {
    const view = makePolicyView({ capabilities: { entra: true }, values: { ssoSessionMaxHours: 4 } });
    const onChange = renderForm(view);
    const input = screen.getByTestId('portal-access-policy-session-hours') as HTMLInputElement;
    expect(input.value).toBe('4');
    fireEvent.change(input, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ ssoSessionMaxHours: null });
    onChange.mockClear();
    fireEvent.change(input, { target: { value: '169' } });
    fireEvent.change(input, { target: { value: '2.5' } });
    fireEvent.change(input, { target: { value: '0' } });
    // An invalid value never reaches the draft: the field goes back to its saved value.
    for (const [d] of onChange.mock.calls) expect(d).not.toHaveProperty('ssoSessionMaxHours');
    expect(screen.getByTestId('portal-access-policy-ssoSessionMaxHours-error')).toHaveTextContent('Enter a whole number of hours from 1 to 168.');
  });

  it('session hours: typing past the range drops the valid prefix from the draft and reports invalid', () => {
    const onInvalidChange = vi.fn();
    const view = makePolicyView({ capabilities: { entra: true } });
    const onChange = renderForm(view, {}, { onInvalidChange });
    const input = screen.getByTestId('portal-access-policy-session-hours') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '20' } });
    expect(onChange).toHaveBeenLastCalledWith({ ssoSessionMaxHours: 20 });
    expect(onInvalidChange).toHaveBeenLastCalledWith(false);
    // The draft prop is not re-rendered here; the form computes from the draft it was given ({}).
    fireEvent.change(input, { target: { value: '200' } });
    expect(onChange).toHaveBeenLastCalledWith({});
    expect(onInvalidChange).toHaveBeenLastCalledWith(true);
    fireEvent.change(input, { target: { value: '24' } });
    expect(onChange).toHaveBeenLastCalledWith({ ssoSessionMaxHours: 24 });
    expect(onInvalidChange).toHaveBeenLastCalledWith(false);
  });

  it('renders the entra slot under the Microsoft row only when the row is visible', () => {
    renderForm(makePolicyView(), {}, { entraSlot: <div data-testid="slot">tenant</div> });
    expect(screen.queryByTestId('slot')).toBeNull();
    cleanup();
    renderForm(makePolicyView({ capabilities: { entra: true } }), {}, { entraSlot: <div data-testid="slot">tenant</div> });
    expect(screen.getByTestId('slot')).toBeInTheDocument();
  });

  it('sso_only stays disabled while Microsoft is on but the org tenant is not proven', () => {
    renderForm(makePolicyView({ capabilities: { entra: true }, inherited: { entraEnabled: true }, entraTenantProven: false }));
    expect(radio('portal-access-policy-password-sso_only').disabled).toBe(true);
    cleanup();
    renderForm(makePolicyView({ capabilities: { entra: true }, inherited: { entraEnabled: true }, entraTenantProven: true }));
    expect(radio('portal-access-policy-password-sso_only').disabled).toBe(false);
  });

  describe('W6: self-registration with no verified domain', () => {
    const NO_DOMAIN = 'self-registration-no-domain';
    const selfReg = { selfRegistration: true };

    it('the org form warns when self-registration is on with no verified domain and links to #domains', () => {
      renderForm(makePolicyView({ capabilities: selfReg, values: { selfRegistrationMode: 'approval' }, verifiedDomainCount: 0 }));
      const warning = screen.getByTestId(NO_DOMAIN);
      expect(warning).toHaveTextContent('No verified domain: nobody can register until you verify one.');
      expect(within(warning).getByRole('link')).toHaveAttribute('href', '#domains');
    });

    it('an inherited mode that is on also warns', () => {
      renderForm(makePolicyView({ capabilities: selfReg, inherited: { selfRegistrationMode: 'instant' }, verifiedDomainCount: 0 }));
      expect(screen.getByTestId(NO_DOMAIN)).toBeInTheDocument();
    });

    it('follows the unsaved choice: turning it on warns, turning it off clears the warning', () => {
      renderForm(makePolicyView({ capabilities: selfReg, verifiedDomainCount: 0 }), { selfRegistrationMode: 'instant' });
      expect(screen.getByTestId(NO_DOMAIN)).toBeInTheDocument();
      cleanup();
      renderForm(
        makePolicyView({ capabilities: selfReg, values: { selfRegistrationMode: 'approval' }, verifiedDomainCount: 0 }),
        { selfRegistrationMode: 'off' },
      );
      expect(screen.queryByTestId(NO_DOMAIN)).toBeNull();
    });

    it('no warning while the mode is off or the org has a verified domain', () => {
      renderForm(makePolicyView({ capabilities: selfReg, verifiedDomainCount: 0 }));
      expect(screen.queryByTestId(NO_DOMAIN)).toBeNull();
      cleanup();
      renderForm(makePolicyView({ capabilities: selfReg, values: { selfRegistrationMode: 'approval' }, verifiedDomainCount: 2 }));
      expect(screen.queryByTestId(NO_DOMAIN)).toBeNull();
    });

    it('no warning while the deployment cannot run self-registration', () => {
      renderForm(makePolicyView({ values: { selfRegistrationMode: 'approval' }, verifiedDomainCount: 0 }));
      expect(screen.queryByTestId(NO_DOMAIN)).toBeNull();
    });

    it('the partner form never shows the no-domain warning', () => {
      renderForm(makePolicyView({ kind: 'partner', capabilities: selfReg, values: { selfRegistrationMode: 'approval' } }));
      expect(screen.getByTestId('portal-access-policy-self-registration')).toBeInTheDocument();
      expect(screen.queryByTestId(NO_DOMAIN)).toBeNull();
    });
  });

  describe('W7 (#11384): Google row and provider-conditional copy', () => {
    it('renders the google slot under the Google row only when the row is visible', () => {
      renderForm(makePolicyView({ capabilities: { entra: true } }), {}, { googleSlot: <div data-testid="gslot">domains</div> });
      expect(screen.queryByTestId('gslot')).toBeNull();
      cleanup();
      renderForm(makePolicyView({ capabilities: { google: true } }), {}, { googleSlot: <div data-testid="gslot">domains</div> });
      expect(within(screen.getByTestId('portal-access-policy-google-row')).getByTestId('gslot')).toBeInTheDocument();
    });

    it('an inherited Google method with no verified domain does not enable sso_only (D6 mask)', () => {
      renderForm(makePolicyView({ capabilities: { google: true }, inherited: { googleEnabled: true }, verifiedDomains: [] }));
      expect(radio('portal-access-policy-password-sso_only').disabled).toBe(true);
    });

    it('with Google not available, no Google word renders anywhere on the form', () => {
      const { container } = render(
        <PortalAccessPolicyForm
          view={makePolicyView({ capabilities: { entra: true, selfRegistration: true }, values: { passwordMode: 'sso_only' }, passwordModeFallback: true })}
          draft={{}}
          onChange={vi.fn()}
        />,
      );
      const text = container.textContent ?? '';
      expect(text).not.toMatch(/google/i);
      expect(text).toContain('Off — Microsoft only');
      expect(text).toContain('First Microsoft sign-in');
      expect(text).toContain('Microsoft session length (hours)');
      expect(text).toContain('Password sign-in is on because Microsoft sign-in is not enabled.');
    });

    it('with only Google available the copy names Google, and with both it names both', () => {
      const { container, unmount } = render(
        <PortalAccessPolicyForm view={makePolicyView({ capabilities: { google: true }, passwordModeFallback: true })} draft={{}} onChange={vi.fn()} />,
      );
      expect(container.textContent).toContain('Off — Google only');
      expect(container.textContent).toContain('Available once Google sign-in is turned on.');
      expect(container.textContent).toContain('First Google sign-in');
      expect(container.textContent).not.toMatch(/microsoft/i);
      unmount();
      const both = render(
        <PortalAccessPolicyForm view={makePolicyView({ capabilities: { entra: true, google: true } })} draft={{}} onChange={vi.fn()} />,
      );
      expect(both.container.textContent).toContain('Off — Microsoft/Google only');
      expect(both.container.textContent).toContain('Available once Microsoft or Google sign-in is turned on.');
    });
  });
});
