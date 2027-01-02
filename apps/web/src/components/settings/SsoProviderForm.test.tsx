import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SSO_OIDC_PRESET_IDS } from '@breeze/shared';
import SsoProviderForm, { type ProviderPreset, type Role } from './SsoProviderForm';

const ROLES: Role[] = [
  { id: 'org-role', name: 'Org Technician', scope: 'organization' },
  { id: 'partner-role', name: 'Partner Technician', scope: 'partner' },
];

// SR2-10 Fix 1: a built-in system role can never be resolved by SSO JIT
// provisioning (its org_id/partner_id are always NULL), so config time now
// 400s it — the dropdown must not offer it in the first place.
const ROLES_WITH_SYSTEM: Role[] = [
  ...ROLES,
  { id: 'system-org-role', name: 'Built-in Org Admin', scope: 'organization', isSystem: true },
  { id: 'system-partner-role', name: 'Built-in Partner Admin', scope: 'partner', isSystem: true },
];

describe('SsoProviderForm ownership selector', () => {
  it('shows the ownership selector on create for partner-scope users', () => {
    render(<SsoProviderForm showOwnerScope roles={ROLES} />);
    expect(screen.getByTestId('sso-provider-owner')).toBeTruthy();
    expect(screen.getByTestId('sso-provider-owner-org')).toBeTruthy();
    expect(screen.getByTestId('sso-provider-owner-partner')).toBeTruthy();
  });

  it('hides the selector when not partner-scope', () => {
    render(<SsoProviderForm showOwnerScope={false} roles={ROLES} />);
    expect(screen.queryByTestId('sso-provider-owner')).toBeNull();
  });

  it('hides the selector on edit (create-only)', () => {
    render(<SsoProviderForm showOwnerScope isEditing roles={ROLES} />);
    expect(screen.queryByTestId('sso-provider-owner')).toBeNull();
  });

  it('defaults to organization scope and shows org roles', () => {
    render(<SsoProviderForm showOwnerScope roles={ROLES} />);
    const orgRadio = screen.getByTestId('sso-provider-owner-org') as HTMLInputElement;
    expect(orgRadio.checked).toBe(true);
    expect(screen.getByRole('option', { name: 'Org Technician' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Partner Technician' })).toBeNull();
  });

  it('offers no default role and no accounts when partner scope is selected, and says that people are invited', () => {
    render(<SsoProviderForm showOwnerScope roles={ROLES} />);
    fireEvent.click(screen.getByTestId('sso-provider-owner-partner'));
    expect(screen.queryByLabelText('Default role for new users')).toBeNull();
    expect(screen.queryByLabelText(/Auto-provision users/)).toBeNull();
    expect(screen.getByTestId('sso-partner-invite-note')).toHaveTextContent(/invite/i);
    fireEvent.click(screen.getByTestId('sso-provider-owner-org'));
    expect(screen.getByRole('option', { name: 'Org Technician' })).toBeTruthy();
    expect(screen.getByLabelText(/Auto-provision users/)).toBeChecked();
  });

  it('submits ownerScope: "partner" in the payload when the partner radio is selected', async () => {
    const onSubmit = vi.fn();
    render(<SsoProviderForm showOwnerScope roles={ROLES} onSubmit={onSubmit} />);

    fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Acme Okta' } });
    fireEvent.click(screen.getByTestId('sso-provider-owner-partner'));
    fireEvent.click(screen.getByRole('button', { name: /save provider/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ ownerScope: 'partner' }));
  });

  it('submits ownerScope: "organization" on the default (unchanged) path', async () => {
    const onSubmit = vi.fn();
    render(<SsoProviderForm showOwnerScope roles={ROLES} onSubmit={onSubmit} />);

    fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Acme Okta' } });
    fireEvent.click(screen.getByRole('button', { name: /save provider/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ ownerScope: 'organization' }));
  });

  // SR2-10 Fix 1: the API now 400s a defaultRoleId that isn't scoped to the
  // provider's own org/partner — a built-in system role never is (its
  // org_id/partner_id are always NULL). Filtering it out of the dropdown means
  // an admin literally cannot select a role guaranteed to fail.
  it('excludes isSystem roles from the org default-role dropdown', () => {
    render(<SsoProviderForm showOwnerScope roles={ROLES_WITH_SYSTEM} />);
    expect(screen.getByRole('option', { name: 'Org Technician' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Built-in Org Admin' })).toBeNull();
  });
});

// #7252: in the All-organizations (fleet) view there is no org for an
// org-owned provider to belong to — POST /sso/providers with ownerScope
// 'organization' and no org is guaranteed to 400. The form must never default
// to (or allow) that option there.
describe('SsoProviderForm in the All-organizations view (#7252)', () => {
  it('defaults a full-partner admin to partner scope and disables "This organization"', async () => {
    const onSubmit = vi.fn();
    render(
      <SsoProviderForm showOwnerScope noOrgSelected canManagePartnerWide roles={ROLES} onSubmit={onSubmit} />
    );

    const orgRadio = screen.getByTestId('sso-provider-owner-org') as HTMLInputElement;
    const partnerRadio = screen.getByTestId('sso-provider-owner-partner') as HTMLInputElement;
    expect(partnerRadio.checked).toBe(true);
    expect(partnerRadio.disabled).toBe(false);
    expect(orgRadio.checked).toBe(false);
    expect(orgRadio.disabled).toBe(true);
    expect(screen.getByTestId('sso-provider-owner-org-hint')).toBeTruthy();
    // The form starts on the partner axis, which creates no accounts.
    expect(screen.getByTestId('sso-partner-invite-note')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Authentik' } });
    fireEvent.click(screen.getByRole('button', { name: /save provider/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ ownerScope: 'partner' }));
  });

  it('blocks a selected-org partner user (no partner-wide rights) from submitting a request that must fail', async () => {
    const onSubmit = vi.fn();
    render(
      <SsoProviderForm
        showOwnerScope
        noOrgSelected
        canManagePartnerWide={false}
        roles={ROLES}
        onSubmit={onSubmit}
      />
    );

    const orgRadio = screen.getByTestId('sso-provider-owner-org') as HTMLInputElement;
    const partnerRadio = screen.getByTestId('sso-provider-owner-partner') as HTMLInputElement;
    expect(orgRadio.disabled).toBe(true);
    expect(partnerRadio.disabled).toBe(true);
    expect(screen.getByTestId('sso-provider-owner-blocked').textContent).toMatch(/select an organization/i);

    const save = screen.getByRole('button', { name: /save provider/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Authentik' } });
    // A disabled button can't be clicked, but Enter in a field still submits the form.
    fireEvent.submit(save.closest('form')!);
    // Give react-hook-form's async submit a chance to run before asserting the negative.
    await new Promise((r) => setTimeout(r, 50));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('moves off "This organization" if the org selection is cleared while the form is open', async () => {
    const onSubmit = vi.fn();
    const { rerender } = render(
      <SsoProviderForm showOwnerScope canManagePartnerWide roles={ROLES} onSubmit={onSubmit} />
    );
    expect((screen.getByTestId('sso-provider-owner-org') as HTMLInputElement).checked).toBe(true);

    rerender(
      <SsoProviderForm showOwnerScope noOrgSelected canManagePartnerWide roles={ROLES} onSubmit={onSubmit} />
    );
    await waitFor(() =>
      expect((screen.getByTestId('sso-provider-owner-partner') as HTMLInputElement).checked).toBe(true)
    );

    fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Authentik' } });
    fireEvent.click(screen.getByRole('button', { name: /save provider/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ ownerScope: 'partner' }));
  });

  it('with an org selected, a selected-org partner user keeps "This organization" and cannot pick partner', () => {
    render(<SsoProviderForm showOwnerScope canManagePartnerWide={false} roles={ROLES} />);
    const orgRadio = screen.getByTestId('sso-provider-owner-org') as HTMLInputElement;
    const partnerRadio = screen.getByTestId('sso-provider-owner-partner') as HTMLInputElement;
    expect(orgRadio.checked).toBe(true);
    expect(orgRadio.disabled).toBe(false);
    expect(partnerRadio.disabled).toBe(true);
    expect(screen.queryByTestId('sso-provider-owner-blocked')).toBeNull();
    expect((screen.getByRole('button', { name: /save provider/i }) as HTMLButtonElement).disabled).toBe(false);
  });
});

// #9601: the preset dropdown's option values must be the ids the API publishes
// from GET /sso/presets (and the create route accepts). The Azure AD option
// used to be 'azure' while the API key is 'azure-ad', so picking it filled
// nothing. The presets below are keyed by the shared id tuple the API's
// PROVIDER_PRESETS table is typed against.
describe('SsoProviderForm preset autofill (#9601)', () => {
  const PRESETS: ProviderPreset[] = SSO_OIDC_PRESET_IDS.map(id => ({
    id,
    name: id,
    scopes: `openid ${id}-scope`,
    attributeMapping: {
      email: 'email',
      name: 'name',
      firstName: `${id}-given`,
      lastName: `${id}-family`
    }
  }));

  it('offers exactly one option per API preset id, plus Custom', () => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    const select = screen.getByLabelText(/Provider preset/i) as HTMLSelectElement;
    const values = Array.from(select.options).map(o => o.value).filter(Boolean);
    expect(values.sort()).toEqual([...SSO_OIDC_PRESET_IDS].sort());
  });

  it.each(SSO_OIDC_PRESET_IDS)('selecting %s fills scopes and the attribute mapping', async id => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    fireEvent.change(screen.getByLabelText(/Provider preset/i), { target: { value: id } });

    await waitFor(() =>
      expect((document.getElementById('provider-scopes') as HTMLInputElement).value).toBe(`openid ${id}-scope`)
    );
    expect(
      (document.getElementById('attr-first-name') as HTMLInputElement | null)?.value
    ).toBe(`${id}-given`);
    expect(
      (document.getElementById('attr-last-name') as HTMLInputElement | null)?.value
    ).toBe(`${id}-family`);
  });
});

// #9948: switching preset must replace every preset-derived field. Okta sets a
// groups claim and Azure AD does not, so Okta -> Azure used to leave
// `groups=groups` behind (a partial setValue merge). The groups claim feeds
// group-based role mapping, so a stale one must never ride along silently.
describe('SsoProviderForm preset switch resets preset-derived fields (#9948)', () => {
  const OKTA: ProviderPreset = {
    id: 'okta',
    name: 'Okta',
    scopes: 'openid profile email groups',
    attributeMapping: { email: 'email', name: 'name', firstName: 'given_name', lastName: 'family_name', groups: 'groups' }
  };
  const AZURE: ProviderPreset = {
    id: 'azure-ad',
    name: 'Azure AD',
    scopes: 'openid profile email',
    attributeMapping: { email: 'email', name: 'name', firstName: 'given_name', lastName: 'family_name' }
  };
  const PRESETS = [OKTA, AZURE];

  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  const presetSelect = () => screen.getByLabelText(/Provider preset/i) as HTMLSelectElement;
  const pick = (value: string) => fireEvent.change(presetSelect(), { target: { value } });

  it('Okta -> Azure AD clears the groups claim Okta set', async () => {
    const onSubmit = vi.fn();
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} onSubmit={onSubmit} />);

    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    pick('azure-ad');

    await waitFor(() => expect(field('provider-scopes').value).toBe('openid profile email'));
    expect(field('attr-groups').value).toBe('');
    expect(screen.queryByTestId('sso-preset-replace-confirm')).toBeNull();

    fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Contoso Entra' } });
    fireEvent.click(screen.getByRole('button', { name: /save provider/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const submitted = onSubmit.mock.calls[0][0];
    expect(submitted.preset).toBe('azure-ad');
    expect(submitted.attributeMapping.groups ?? '').toBe('');
  });

  it('asks before replacing a mapping the admin edited; Cancel keeps the edits and the old preset', async () => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);

    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    fireEvent.change(field('attr-groups'), { target: { value: 'roles' } });

    pick('azure-ad');
    expect(await screen.findByTestId('sso-preset-replace-confirm')).toBeTruthy();
    // Nothing is replaced until the admin answers.
    expect(field('attr-groups').value).toBe('roles');

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('sso-preset-replace-confirm')).toBeNull());
    expect(presetSelect().value).toBe('okta');
    expect(field('attr-groups').value).toBe('roles');
    expect(field('provider-scopes').value).toBe('openid profile email groups');
  });

  it('asks before replacing an edited mapping; Confirm applies the new preset in full', async () => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);

    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    fireEvent.change(field('attr-groups'), { target: { value: 'roles' } });

    pick('azure-ad');
    fireEvent.click(await screen.findByTestId('sso-preset-replace-confirm'));

    await waitFor(() => expect(field('attr-groups').value).toBe(''));
    expect(presetSelect().value).toBe('azure-ad');
    expect(field('provider-scopes').value).toBe('openid profile email');
  });

  it('on edit, picking a preset never silently overwrites the stored mapping', async () => {
    render(
      <SsoProviderForm
        isEditing
        presets={PRESETS}
        roles={ROLES}
        defaultValues={{
          name: 'Live Okta',
          scopes: 'openid profile email groups',
          attributeMapping: { email: 'email', name: 'name', groups: 'custom_groups' }
        }}
      />
    );

    pick('azure-ad');
    expect(await screen.findByTestId('sso-preset-replace-confirm')).toBeTruthy();
    expect(field('attr-groups').value).toBe('custom_groups');
  });

  it('on edit, Cancel keeps the stored mapping and the stored preset; Replace applies the preset in full', async () => {
    render(
      <SsoProviderForm
        isEditing
        presets={PRESETS}
        roles={ROLES}
        defaultValues={{
          name: 'Live Okta',
          preset: 'okta',
          scopes: 'openid profile email groups',
          attributeMapping: { email: 'email', name: 'name', groups: 'custom_groups' }
        }}
      />
    );
    // Opening the form never applies the stored preset over the stored mapping.
    expect(field('attr-groups').value).toBe('custom_groups');

    pick('azure-ad');
    await screen.findByTestId('sso-preset-replace-confirm');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('sso-preset-replace-confirm')).toBeNull());
    expect(presetSelect().value).toBe('okta');
    expect(field('attr-groups').value).toBe('custom_groups');

    pick('azure-ad');
    fireEvent.click(await screen.findByTestId('sso-preset-replace-confirm'));
    await waitFor(() => expect(field('attr-groups').value).toBe(''));
    expect(field('attr-first-name').value).toBe('given_name');
    expect(field('provider-scopes').value).toBe('openid profile email');
  });

  it('asks on a create form whose caller supplied the mapping', async () => {
    render(
      <SsoProviderForm
        presets={PRESETS}
        roles={ROLES}
        defaultValues={{ attributeMapping: { email: 'mail', name: 'cn', groups: 'memberOf' } }}
      />
    );
    pick('okta');
    expect(await screen.findByTestId('sso-preset-replace-confirm')).toBeTruthy();
    expect(field('attr-groups').value).toBe('memberOf');
  });

  it.each([
    ['provider-scopes', 'openid profile email groups offline_access'],
    ['attr-email', 'upn'],
    ['attr-name', 'display_name'],
    ['attr-first-name', 'first'],
    ['attr-last-name', 'last'],
    ['attr-groups', 'roles']
  ])('an edit to %s alone is enough to ask before switching', async (id, value) => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    fireEvent.change(field(id), { target: { value } });

    pick('azure-ad');
    expect(await screen.findByTestId('sso-preset-replace-confirm')).toBeTruthy();
    expect(field(id).value).toBe(value);
  });

  it('Cancel before any preset was applied returns the select to Custom configuration', async () => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    fireEvent.change(field('provider-scopes'), { target: { value: 'openid email' } });

    pick('okta');
    await screen.findByTestId('sso-preset-replace-confirm');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('sso-preset-replace-confirm')).toBeNull());
    expect(presetSelect().value).toBe('');
    expect(field('provider-scopes').value).toBe('openid email');
    expect(field('attr-groups').value).toBe('');
  });

  it('Okta -> Custom -> Azure AD applies silently when nothing was edited, and asks when something was', async () => {
    const { unmount } = render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    pick('');
    pick('azure-ad');
    await waitFor(() => expect(field('attr-groups').value).toBe(''));
    expect(screen.queryByTestId('sso-preset-replace-confirm')).toBeNull();
    unmount();

    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    pick('');
    fireEvent.change(field('attr-groups'), { target: { value: 'roles' } });
    pick('azure-ad');
    expect(await screen.findByTestId('sso-preset-replace-confirm')).toBeTruthy();
    expect(field('attr-groups').value).toBe('roles');
  });

  it('a later presets prop change never re-applies a preset over edits', async () => {
    const { rerender } = render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    fireEvent.change(field('attr-groups'), { target: { value: 'roles' } });

    rerender(<SsoProviderForm presets={[{ ...OKTA }, { ...AZURE }]} roles={ROLES} />);
    await new Promise(r => setTimeout(r, 50));
    expect(field('attr-groups').value).toBe('roles');
  });

  it('preset options are unavailable until the preset list has loaded', () => {
    render(<SsoProviderForm presets={[]} roles={ROLES} />);
    const options = Array.from(presetSelect().options);
    expect(options.find(o => o.value === '')?.disabled).toBe(false);
    for (const o of options.filter(o => o.value)) expect(o.disabled).toBe(true);
  });

  it('switching to Custom configuration keeps the current values', async () => {
    render(<SsoProviderForm presets={PRESETS} roles={ROLES} />);
    pick('okta');
    await waitFor(() => expect(field('attr-groups').value).toBe('groups'));
    pick('');
    expect(screen.queryByTestId('sso-preset-replace-confirm')).toBeNull();
    expect(field('attr-groups').value).toBe('groups');
  });

  it('offers the connection test only where it does something', () => {
    const { unmount } = render(<SsoProviderForm showOwnerScope roles={ROLES} />);
    expect(screen.queryByRole('button', { name: 'Test Connection' })).toBeNull();
    unmount();
    const onTestConnection = vi.fn();
    render(<SsoProviderForm showOwnerScope isEditing roles={ROLES} onTestConnection={onTestConnection} />);
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(onTestConnection).toHaveBeenCalledOnce();
  });
});

describe('SsoProviderForm by keyboard', () => {
  it('puts the focus into the first wrong field, reads its reason out, and ties it to the field', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<SsoProviderForm onSubmit={onSubmit} />);
    const name = screen.getByLabelText('Provider name');
    const region = document.getElementById('provider-name-error')!;
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();
    expect(name).not.toHaveAttribute('aria-invalid');
    await user.type(screen.getByLabelText('Issuer URL'), 'login');
    await user.clear(screen.getByLabelText('Email attribute'));
    await user.clear(screen.getByLabelText('Display name attribute'));
    fireEvent.submit(name.closest('form')!);
    await waitFor(() => expect(region).toHaveTextContent('Provider name is required'));
    expect(document.getElementById('provider-name-error')).toBe(region);
    expect(name).toHaveFocus();
    for (const [label, reason] of [
      ['Provider name', 'Provider name is required'],
      ['Issuer URL', 'Enter a full address, such as https://your-tenant.okta.com'],
      ['Email attribute', 'Email attribute is required'],
      ['Display name attribute', 'Name attribute is required'],
    ] as const) {
      expect(screen.getByLabelText(label)).toBeInvalid();
      expect(screen.getByLabelText(label)).toHaveAccessibleDescription(reason);
    }
    // Enter again in the same field: nothing moves, so the reason is drawn anew.
    // (The browser itself refuses a wrong address first.)
    await user.clear(screen.getByLabelText('Issuer URL'));
    await user.click(name);
    const first = region.firstElementChild;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(region.firstElementChild).not.toBe(first));
    expect(region).toHaveTextContent('Provider name is required');
    await user.type(name, 'Okta');
    await waitFor(() => expect(name).not.toHaveAttribute('aria-invalid'));
    expect(name).not.toHaveAttribute('aria-describedby');
    expect(region).toBeEmptyDOMElement();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('the button of the client secret says whether it shows or hides, and keeps the focus', async () => {
    const user = userEvent.setup();
    render(<SsoProviderForm />);
    const secret = screen.getByLabelText('Client Secret');
    await user.click(secret);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Show client secret' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(secret).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: 'Hide client secret' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(secret).toHaveAttribute('type', 'password');
  });

  it('Test Connection keeps the focus while the test runs, and a second press starts none', async () => {
    const user = userEvent.setup();
    const onTest = vi.fn();
    const { rerender } = render(<SsoProviderForm isEditing onTestConnection={onTest} />);
    const test = screen.getByRole('button', { name: 'Test Connection' });
    test.focus();
    await user.keyboard('{Enter}');
    rerender(<SsoProviderForm isEditing onTestConnection={onTest} connectionTest={{ issuer: null, answer: null }} />);
    expect(test).toBeEnabled();
    expect(test).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(onTest).toHaveBeenCalledTimes(1);
    expect(test).toHaveFocus();
  });
});
