import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import UserInviteForm from './UserInviteForm';

// The organization-access picker is shared with the Edit User modal (#7034);
// pin the invite form's contract so the extraction cannot regress it.

const ROLES = [{ id: 'role-tech-uuid', name: 'Partner Technician', scope: 'partner' }];
// Server order is alphabetical, so a billing role is often first (#10074).
const ROLES_BILLING_FIRST = [
  { id: 'role-billing-uuid', name: 'Partner Billing', scope: 'partner' },
  { id: 'role-tech-uuid', name: 'Partner Technician', scope: 'partner' },
];
const ORGS = [
  { id: 'org-a-uuid', name: 'Acme Dental' },
  { id: 'org-b-uuid', name: 'Brightside Law' },
];

function fillIdentity() {
  fireEvent.change(screen.getByLabelText(/^Name$/), { target: { value: 'Tessa' } });
  fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'tessa@example.com' } });
}

function chooseRole(roleId = 'role-tech-uuid') {
  fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: roleId } });
}

describe('UserInviteForm — role selection (#10074)', () => {
  it('opens with no role selected, not the first role in the list', () => {
    render(<UserInviteForm roles={ROLES_BILLING_FIRST} />);
    const select = screen.getByTestId('invite-role-select') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.selectedOptions[0]).toHaveTextContent('Choose a role');
    expect(select.selectedOptions[0]).toBeDisabled();
  });

  it('blocks submit until a role is chosen', async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES_BILLING_FIRST} onSubmit={onSubmit} />);
    fillIdentity();
    fireEvent.click(screen.getByRole('button', { name: /send invite/i }));

    expect(await screen.findByText('Select a role')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits the role the user deliberately chose', async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES_BILLING_FIRST} onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole('role-tech-uuid');
    fireEvent.click(screen.getByRole('button', { name: /send invite/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ roleId: 'role-tech-uuid' });
  });
});

describe('UserInviteForm — what the chosen role is for', () => {
  const ROLES_WITH_TEXT = [
    { id: 'role-tech-uuid', name: 'Partner Technician', scope: 'partner', description: 'Access to assigned organizations, can execute scripts' },
    { id: 'role-viewer-uuid', name: 'Partner Viewer', scope: 'partner', description: 'Read-only access to assigned organizations' },
    { id: 'role-own-uuid', name: 'Helpdesk', scope: 'partner', description: null },
    { id: 'role-blank-uuid', name: 'Night shift', scope: 'partner', description: '  ' },
  ];

  it('says nothing before a role is chosen', () => {
    render(<UserInviteForm roles={ROLES_WITH_TEXT} />);
    expect(screen.queryByTestId('invite-role-description')).toBeNull();
    expect(screen.getByTestId('invite-role-select')).not.toHaveAttribute('aria-describedby');
  });

  it('shows the description of the chosen role, tied to the field, and follows the choice', () => {
    render(<UserInviteForm roles={ROLES_WITH_TEXT} />);
    chooseRole('role-tech-uuid');
    expect(screen.getByTestId('invite-role-description')).toHaveTextContent('Access to assigned organizations, can execute scripts');
    expect(screen.getByTestId('invite-role-select')).toHaveAccessibleDescription('Access to assigned organizations, can execute scripts');
    chooseRole('role-viewer-uuid');
    expect(screen.getByTestId('invite-role-select')).toHaveAccessibleDescription('Read-only access to assigned organizations');
  });

  it('announces a change: the live region is there before its text', () => {
    render(<UserInviteForm roles={ROLES_WITH_TEXT} />);
    const region = screen.getByTestId('invite-role-description-live');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();
    chooseRole('role-tech-uuid');
    expect(region).toContainElement(screen.getByTestId('invite-role-description'));
  });

  it.each(['role-own-uuid', 'role-blank-uuid'])('leaves no empty line for a role without a description (%s)', (id) => {
    render(<UserInviteForm roles={ROLES_WITH_TEXT} />);
    chooseRole('role-tech-uuid');
    chooseRole(id);
    expect(screen.queryByTestId('invite-role-description')).toBeNull();
    expect(screen.getByTestId('invite-role-select')).not.toHaveAttribute('aria-describedby');
  });
});

describe('UserInviteForm — organization access', () => {
  it('submits the chosen specific organizations', async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} organizations={ORGS} showOrgAccess onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole();

    fireEvent.change(screen.getByLabelText(/^Access level$/), { target: { value: 'selected' } });
    fireEvent.click(screen.getByPlaceholderText(/search organizations/i));
    fireEvent.click(await screen.findByRole('button', { name: 'Brightside Law' }));
    fireEvent.click(screen.getByRole('button', { name: /send invite/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: 'Tessa',
      email: 'tessa@example.com',
      roleId: 'role-tech-uuid',
      orgAccess: 'selected',
      orgIds: 'org-b-uuid',
    });
  });

  it("blocks 'Specific organizations' with none chosen", async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} organizations={ORGS} showOrgAccess onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole();

    fireEvent.change(screen.getByLabelText(/^Access level$/), { target: { value: 'selected' } });
    fireEvent.click(screen.getByRole('button', { name: /send invite/i }));

    expect(await screen.findByText(/at least one organization/i)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("defaults to 'All organizations'", async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} organizations={ORGS} showOrgAccess onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole();
    fireEvent.click(screen.getByRole('button', { name: /send invite/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ orgAccess: 'all' });
  });
});

// #12683 — an organization member can be limited to some of the organization's sites.
describe('UserInviteForm — site access', () => {
  const SITES = [
    { id: 'site-a-uuid', name: 'Head office' },
    { id: 'site-b-uuid', name: 'Warehouse' },
  ];
  const submit = () => fireEvent.click(screen.getByTestId('invite-submit'));
  const pickSelected = () => fireEvent.change(screen.getByTestId('invite-site-access'), { target: { value: 'selected' } });

  it('is not offered unless asked for', () => {
    render(<UserInviteForm roles={ROLES} sites={SITES} />);
    expect(screen.queryByTestId('invite-site-access')).toBeNull();
  });

  it('starts at all sites', async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} showSiteAccess sites={SITES} onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole();
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ siteAccess: 'all', siteIds: [] });
  });

  it('submits the chosen sites, and not one that was taken off again', async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} showSiteAccess sites={SITES} onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole();
    pickSelected();
    for (const site of SITES) {
      fireEvent.click(screen.getByTestId('invite-site-search'));
      fireEvent.click(await screen.findByTestId(`invite-site-option-${site.id}`));
    }
    fireEvent.click(screen.getByTestId('invite-site-remove-site-a-uuid'));
    submit();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ siteAccess: 'selected', siteIds: ['site-b-uuid'] });
  });

  it('Escape closes the open list and not the dialog', async () => {
    const onCancel = vi.fn();
    render(<UserInviteForm roles={ROLES} showSiteAccess sites={SITES} onCancel={onCancel} />);
    pickSelected();
    const search = screen.getByTestId('invite-site-search');
    search.focus();
    fireEvent.click(search);
    await screen.findByTestId('invite-site-options');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByTestId('invite-site-options')).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
    // The site reach was changed, so closing the window asks first.
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("blocks 'Specific sites' with none chosen", async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} showSiteAccess sites={SITES} onSubmit={onSubmit} />);
    fillIdentity();
    chooseRole();
    pickSelected();
    submit();
    expect(await screen.findByText('Select at least one site')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('says that the sites could not be loaded and reads them again on request', () => {
    const onRetrySites = vi.fn();
    render(<UserInviteForm roles={ROLES} showSiteAccess sites={null} sitesFailed onRetrySites={onRetrySites} />);
    pickSelected();
    expect(screen.getByTestId('invite-site-error')).toHaveTextContent('The sites could not be loaded.');
    fireEvent.click(screen.getByTestId('invite-site-retry'));
    expect(onRetrySites).toHaveBeenCalledTimes(1);
  });
});

describe('UserInviteForm — a refused invite says why', () => {
  const field = (id: string) => screen.getByTestId(id);

  it('ties each reason to its field, reads it out and goes to the first', async () => {
    const onSubmit = vi.fn();
    render(<UserInviteForm roles={ROLES} onSubmit={onSubmit} />);
    fireEvent.click(field('invite-submit'));
    await waitFor(() => expect(field('invite-name-input')).toHaveFocus());
    const reasons = screen.getAllByRole('alert');
    for (const [id, reason] of [
      ['invite-name-input', 'Name is required'],
      ['invite-email-input', 'Enter a valid email address'],
      ['invite-role-select', 'Select a role'],
    ] as const) {
      expect(field(id)).toHaveAttribute('aria-invalid', 'true');
      expect(field(id)).toHaveAccessibleDescription(reason);
      expect(reasons.map((alert) => alert.textContent)).toContain(reason);
    }
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(field('invite-name-input'), { target: { value: 'Tessa' } });
    await waitFor(() => expect(field('invite-name-input')).not.toHaveAttribute('aria-invalid'));
    expect(field('invite-name-input')).not.toHaveAttribute('aria-describedby');
  });

  it('keeps what a role is for beside the reason of another field', async () => {
    render(<UserInviteForm roles={[{ id: 'r-1', name: 'Technician', scope: 'partner', description: 'Runs scripts' }]} />);
    chooseRole('r-1');
    fireEvent.click(field('invite-submit'));
    await waitFor(() => expect(field('invite-name-input')).toHaveFocus());
    expect(field('invite-role-select')).toHaveAccessibleDescription('Runs scripts');
    expect(field('invite-role-select')).not.toHaveAttribute('aria-invalid');
  });

  it('leaves the reasons to the form, not to the browser', () => {
    render(<UserInviteForm roles={ROLES} />);
    expect(field('invite-submit').closest('form')).toHaveAttribute('novalidate');
  });
});
