import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import OrgAccessFields from './OrgAccessFields';
import SiteAccessFields from './SiteAccessFields';
import UserInviteForm from './UserInviteForm';

// The reason of a refused choice belongs to the search field: a person who comes
// back to it hears what is missing, and every further Save says it again.

const ORGS = [{ id: 'org-a', name: 'Acme Dental' }];
const SITES = [{ id: 'site-a', name: 'Main Office' }];
const ROLES = [{ id: 'role-1', name: 'Technician', scope: 'partner' }];

describe('the reason of a refused choice', () => {
  it('describes the search field of the organizations, and only while there is one', () => {
    const fields = (error?: string) => (
      <OrgAccessFields idPrefix="t" orgAccess="selected" orgIds={[]} organizations={ORGS} onChange={() => {}} orgIdsError={error} />
    );
    const { rerender } = render(fields());
    const search = screen.getByTestId('t-org-search');
    expect(search).not.toHaveAttribute('aria-invalid');
    expect(search).not.toHaveAttribute('aria-describedby');
    rerender(fields('Pick one'));
    expect(search).toHaveAttribute('aria-invalid', 'true');
    expect(search).toHaveAccessibleDescription('Pick one');
    // Said once, by the field, not by the group around it too.
    expect(screen.getByRole('group')).not.toHaveAttribute('aria-describedby');
  });

  it('describes the search field of the sites, in an alert that is there before its text', () => {
    const fields = (error?: string) => (
      <SiteAccessFields idPrefix="t" siteAccess="selected" siteIds={[]} sites={SITES} onChange={() => {}} siteIdsError={error} />
    );
    const { rerender } = render(fields());
    const region = screen.getByRole('alert');
    expect(region).toBeEmptyDOMElement();
    expect(screen.getByTestId('t-site-search')).not.toHaveAttribute('aria-invalid');
    rerender(fields('Pick a site'));
    expect(screen.getByRole('alert')).toBe(region);
    expect(region).toHaveTextContent('Pick a site');
    expect(screen.getByTestId('t-site-search')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('t-site-search')).toHaveAccessibleDescription('Pick a site');
  });
});

describe('the invitation, refused for its choice', () => {
  const send = () => fireEvent.click(screen.getByTestId('invite-submit'));
  const identity = () => {
    fireEvent.change(screen.getByTestId('invite-name-input'), { target: { value: 'Tessa' } });
    fireEvent.change(screen.getByTestId('invite-email-input'), { target: { value: 'tessa@example.com' } });
    fireEvent.change(screen.getByTestId('invite-role-select'), { target: { value: 'role-1' } });
  };
  const open = (kind: 'org' | 'site') => {
    const onSubmit = vi.fn();
    render(kind === 'org'
      ? <UserInviteForm roles={ROLES} organizations={ORGS} showOrgAccess onSubmit={onSubmit} />
      : <UserInviteForm roles={ROLES} sites={SITES} showSiteAccess onSubmit={onSubmit} />);
    fireEvent.change(document.getElementById(kind === 'org' ? 'invite-access' : 'invite-site-access')!, { target: { value: 'selected' } });
    return onSubmit;
  };

  it.each(['org', 'site'] as const)('moves the focus to the search field when it is the only error (%s), without opening the list', async (kind) => {
    const onSubmit = open(kind);
    identity();
    send();
    await waitFor(() => expect(screen.getByTestId(`invite-${kind}-search`)).toHaveFocus());
    expect(screen.queryByTestId(`invite-${kind}-options`)).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('leaves the focus to the first field with an error when there is another one', async () => {
    open('org');
    send();
    await waitFor(() => expect(screen.getByTestId('invite-name-input')).toHaveFocus());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('invite-name-input')).toHaveFocus();
  });

  it.each(['org', 'site'] as const)('a second press puts the same reason into the alert anew, so it is read again (%s)', async (kind) => {
    open(kind);
    identity();
    send();
    const reason = await screen.findByText(kind === 'org' ? 'Provide at least one organization' : 'Select at least one site');
    const region = reason.closest('[role="alert"]');
    send();
    await waitFor(() => expect(reason).not.toBeInTheDocument());
    expect(region).toBeInTheDocument();
    expect(region).toHaveTextContent(reason.textContent!);
  });
});
