import { expect, type Page } from '@playwright/test';
import { waitForAppReady } from './hydration';

/**
 * The organization record (`/organizations/:id`, #5075).
 *
 * Selectors are `data-testid` only per `e2e-tests/README.md`. Tab content
 * beyond Overview/Tickets/Contracts & Billing (Contacts, Sites, Devices,
 * Activity) belongs to a parallel wave (W02) and isn't modeled here yet — add
 * it alongside that work rather than guessing at testids that don't exist.
 */
export class OrganizationRecordPage {
  constructor(private page: Page) {}

  url = (orgId: string, hash = '') => `/organizations/${orgId}${hash}`;

  header = () => this.page.getByTestId('org-record-header');
  scopeChip = () => this.page.getByTestId('org-record-scope-chip');
  workHereButton = () => this.page.getByTestId('org-record-work-here');

  overviewTab = () => this.page.getByTestId('org-overview-tab');

  ticketsTab = () => this.page.getByTestId('org-tickets-tab');
  ticketsStatusTab = (id: 'open' | 'all' | 'closed') => this.page.getByTestId(`org-tickets-tab-${id}`);
  ticketsNewButton = () => this.page.getByTestId('org-tickets-new');
  ticketsError = () => this.page.getByTestId('org-tickets-error');

  usersTab = () => this.page.getByTestId('org-users-tab');
  usersInviteButton = () => this.page.getByTestId('org-users-empty-invite').or(this.page.getByTestId('user-list-invite'));
  inviteForm = () => this.page.getByTestId('invite-user-modal');
  inviteError = () => this.page.getByTestId('invite-error');
  /** The list draws each person twice, as a table row and as a card for a small screen; this is the row. */
  userRow = (userId: string) => this.page.getByTestId(`users-table-row-${userId}`);
  userEdit = (userId: string) => this.userRow(userId).getByTestId(`user-edit-${userId}`);
  /** The row's menu: everything but Edit is in it, and is in the page only while it is open. */
  userMenu = (userId: string) => this.userRow(userId).getByTestId(`user-menu-${userId}`);
  async pickFromUserMenu(action: 'remove' | 'reset-mfa' | 'resend-invite', userId: string) {
    await this.userMenu(userId).click();
    await this.page.getByTestId(`user-${action}-${userId}`).click();
  }

  async inviteUser(user: { name: string; email: string; roleId: string }) {
    await this.usersInviteButton().click();
    await this.page.getByTestId('invite-name-input').fill(user.name);
    await this.page.getByTestId('invite-email-input').fill(user.email);
    await this.page.getByTestId('invite-role-select').selectOption(user.roleId);
    await this.page.getByTestId('invite-submit').click();
  }

  /** Close the message about an invite. Without a mail service it holds the link, stays until closed, and lies over the row menu. */
  async dismissInviteToast() {
    const toast = this.page.getByTestId('toast');
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
  }

  billingTab = () => this.page.getByTestId('org-billing-tab');
  billingSection = (id: 'contracts' | 'invoices' | 'quotes') => this.page.getByTestId(`org-billing-section-${id}`);

  async goto(orgId: string, hash = '') {
    await this.page.goto(this.url(orgId, hash));
    await waitForAppReady(this.page, 'org-record-header');
  }
}
