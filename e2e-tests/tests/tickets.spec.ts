import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { AuthPage } from '../pages/AuthPage';
import { TicketsPage } from '../pages/TicketsPage';
import { skipProductTour } from '../helpers/productTour';

test.describe.configure({ mode: 'serial' });
test.beforeEach(clearRefreshState);
test.beforeEach(({ cleanPage }) => skipProductTour(cleanPage));

test.describe('tickets', () => {
  test('create, reply, internal note, resolve', async ({ cleanPage }) => {
    test.setTimeout(120_000); // serial multi-step flow: login + create + reply + note + resolve

    const auth = new AuthPage(cleanPage);
    // Not auth.goto(): its form[data-hydrated="true"] hydration sentinel was
    // never merged into the app code, so that wait always times out. Wait for
    // React hydration via the fiber expando on the login form instead —
    // clicking submit pre-hydration triggers a native GET form submission.
    await cleanPage.goto(`${auth.url}?next=${encodeURIComponent('/tickets')}`);
    await auth.page_().waitFor();
    await cleanPage.waitForFunction(() => {
      const form = document.querySelector('form');
      return !!form && Object.keys(form).some((k) => k.startsWith('__reactFiber$'));
    });
    await auth.signIn(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/tickets(\?|$|#)/);

    const tickets = new TicketsPage(cleanPage);
    await tickets.heading().waitFor();

    // Create
    await tickets.createButton().click();
    await tickets.formSubject().waitFor();
    await tickets.formOrg().selectOption({ index: 1 });
    await tickets.formSubject().fill('E2E smoke ticket');
    await tickets.formSubmit().click();
    await cleanPage.waitForURL(/\/tickets#/);
    await tickets.workbench().waitFor();
    await expect(tickets.workbenchNumber()).toContainText('T-');

    // Public reply
    await tickets.composerInput().fill('Public reply from e2e');
    await tickets.composerSend().click();
    await expect(cleanPage.getByTestId('ticket-feed')).toContainText('Public reply from e2e');

    // Internal note shows the safety banner
    await tickets.composerInternalTab().click();
    await expect(tickets.composerInternalBanner()).toBeVisible();
    await tickets.composerInput().fill('Internal note from e2e');
    await tickets.composerSend().click();
    await expect(cleanPage.getByTestId('ticket-feed')).toContainText('Internal note from e2e');

    // Resolve requires a note
    const ticketNumber = (await tickets.workbenchNumber().textContent())?.trim();
    // The options are the partner's own statuses: their value is a row id, so the seeded name picks one.
    await tickets.statusSelect().selectOption({ label: 'Resolved' });
    await tickets.resolveNote().waitFor();
    await tickets.resolveNote().fill('Resolved by e2e');
    await tickets.resolveSubmit().click();
    // Resolving keeps the ticket in focus (the next ticket is only offered,
    // never opened), so the resolved state is checked in place.
    await expect(tickets.workbenchNumber()).toHaveText(ticketNumber!);
    await expect(tickets.statusSelected()).toHaveText('Resolved');
  });

  test('comment edit/delete + inline subject edit', async ({ cleanPage }) => {
    test.setTimeout(120_000); // serial multi-step flow: login + create + reply + edit + delete + subject edit

    const auth = new AuthPage(cleanPage);
    await cleanPage.goto(`${auth.url}?next=${encodeURIComponent('/tickets')}`);
    await auth.page_().waitFor();
    await cleanPage.waitForFunction(() => {
      const form = document.querySelector('form');
      return !!form && Object.keys(form).some((k) => k.startsWith('__reactFiber$'));
    });
    await auth.signIn(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/tickets(\?|$|#)/);

    const tickets = new TicketsPage(cleanPage);
    await tickets.heading().waitFor();

    // Create a ticket
    await tickets.createButton().click();
    await tickets.formSubject().waitFor();
    await tickets.formOrg().selectOption({ index: 1 });
    await tickets.formSubject().fill('E2E edit/delete smoke ticket');
    await tickets.formSubmit().click();
    await cleanPage.waitForURL(/\/tickets#/);
    await tickets.workbench().waitFor();
    await expect(tickets.workbenchNumber()).toContainText('T-');

    // Post a public reply
    await tickets.composerInput().fill('Reply to be edited');
    await tickets.composerSend().click();
    await expect(cleanPage.getByTestId('ticket-feed')).toContainText('Reply to be edited');

    // Edit the reply — window.prompt fires; handler registered inside editFirstComment
    await tickets.editFirstComment('Edited reply content');
    // Wait for the feed to re-render with the edited badge
    await cleanPage.locator('[data-testid^="ticket-comment-edited-"]').first().waitFor();

    // Delete the reply — window.confirm fires; handler registered inside deleteFirstComment
    await tickets.deleteFirstComment();
    // The deleted tombstone should now appear (the comment row is replaced)
    await cleanPage.locator('[data-testid^="ticket-comment-deleted-"]').first().waitFor();

    // Edit the subject inline
    await tickets.editSubject('Renamed subject via e2e');
    // Reload to confirm the new subject persisted server-side
    await cleanPage.reload();
    await tickets.workbench().waitFor();
    await expect(tickets.subjectEdit()).toHaveValue('Renamed subject via e2e');
  });
});
