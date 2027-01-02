import { expect, type Page } from '@playwright/test';

export class TicketsPage {
  url = '/tickets';

  constructor(private page: Page) {}

  heading = () => this.page.getByTestId('tickets-heading');
  queue = () => this.page.getByTestId('tickets-queue');
  empty = () => this.page.getByTestId('tickets-empty');
  createButton = () => this.page.getByTestId('tickets-create-button');
  tab = (id: string) => this.page.getByTestId(`tickets-tab-${id}`);
  quickFilter = (id: 'unreadReplies' | 'waitingForTechnician' | 'wantsPerson' | 'imported') => this.page.getByTestId(`tickets-filter-bar-quick-${id}`);
  row = (id: string) => this.page.getByTestId(`ticket-row-${id}`);
  workbench = () => this.page.getByTestId('ticket-workbench');
  // Focus view: the ticket replaces the board in place; this returns to it.
  focusBack = () => this.page.getByTestId('ticket-focus-back');
  // The focus header's More menu (move, merge, delete). Its items exist only
  // while it is open, and it renders nothing when no action applies.
  moreMenu = () => this.page.getByTestId('ticket-workbench-more');
  workbenchNumber = () => this.page.getByTestId('ticket-workbench-number');
  statusSelect = () => this.page.getByTestId('ticket-workbench-status');
  /** The option the status select shows. */
  statusSelected = () => this.statusSelect().locator('option:checked');
  resolveNote = () => this.page.getByTestId('ticket-workbench-resolve-note');
  resolveSubmit = () => this.page.getByTestId('ticket-workbench-resolve-submit');
  composerInput = () => this.page.getByTestId('ticket-composer-input');
  composerInternalTab = () => this.page.getByTestId('ticket-composer-tab-internal');
  composerInternalBanner = () => this.page.getByTestId('ticket-composer-internal-banner');
  composerSend = () => this.page.getByTestId('ticket-composer-send');
  subject = () => this.page.getByTestId('ticket-workbench-subject');
  subjectEditButton = () => this.page.getByTestId('ticket-workbench-subject-edit-btn');
  subjectEdit = () => this.page.getByTestId('ticket-workbench-subject-edit');
  feed = () => this.page.getByTestId('ticket-feed');

  // Merge (#8972). "Merge into…" is a More menu item: use openMerge().
  mergeOpen = () => this.page.getByTestId('ticket-merge-open');
  mergePicker = () => this.page.getByTestId('ticket-merge-picker');
  mergeOption = (id: string) => this.page.getByTestId(`ticket-merge-option-${id}`);
  mergePreview = () => this.page.getByTestId('ticket-merge-preview');
  mergeNotify = () => this.page.getByTestId('ticket-merge-notify');
  mergeConfirm = () => this.page.getByTestId('ticket-merge-confirm');
  mergedBanner = () => this.page.getByTestId('ticket-merged-banner');
  showMergedToggle = () => this.page.getByTestId('ticket-list-show-merged');
  rowMergedChip = (id: string) => this.page.getByTestId(`ticket-row-merged-${id}`);

  // Create form
  formOrg = () => this.page.getByTestId('create-ticket-org-input');
  formSubject = () => this.page.getByTestId('create-ticket-subject-input');
  formSubmit = () => this.page.getByTestId('create-ticket-submit');

  async goto() {
    await this.page.goto(this.url);
    await this.heading().waitFor();
  }

  /** From a ticket in focus back to the triage board (its heading and Create button are hidden in focus). */
  async backToBoard(): Promise<void> {
    await this.focusBack().click();
    await this.heading().waitFor();
  }

  /** Open the More menu, then its "Merge into…" item. */
  async openMerge(): Promise<void> {
    await this.moreMenu().click();
    await this.mergeOpen().click();
  }

  /**
   * Edit the first comment in the feed using the inline textarea editor.
   * Clicks the edit button to open the editor, fills in the new text, then
   * clicks Save to submit.
   */
  async editFirstComment(text: string): Promise<void> {
    // Find the first edit button by matching the testid prefix.
    const editBtn = this.page.locator('[data-testid^="ticket-comment-edit-"]').first();
    await editBtn.waitFor();
    const testId = await editBtn.getAttribute('data-testid');
    const commentId = testId?.replace('ticket-comment-edit-', '') ?? '';

    await editBtn.click();

    // The inline textarea should now be visible; fill it with the new text.
    const textarea = this.page.getByTestId(`ticket-comment-edit-textarea-${commentId}`);
    await textarea.waitFor();
    await textarea.fill(text);

    // Click the Save button.
    await this.page.getByTestId(`ticket-comment-edit-save-${commentId}`).click();
  }

  /**
   * Delete the first comment in the feed using the ConfirmDialog.
   * Clicks the delete button, then clicks the confirm button in the dialog.
   */
  async deleteFirstComment(): Promise<void> {
    // Find the first delete button by matching the testid prefix.
    const deleteBtn = this.page.locator('[data-testid^="ticket-comment-delete-"]').first();
    await deleteBtn.waitFor();

    await deleteBtn.click();

    // The ConfirmDialog should appear; click the confirm button.
    const confirmBtn = this.page.getByTestId('ticket-comment-delete-confirm');
    await confirmBtn.waitFor();
    await confirmBtn.click();
  }

  /**
   * Edit the ticket subject in place: the pencil beside the heading opens the
   * field, and Enter saves it. Waits for the answer, so a reload may follow.
   */
  async editSubject(text: string): Promise<void> {
    await this.subjectEditButton().click();
    const input = this.subjectEdit();
    await input.fill(text);
    const saved = this.page.waitForResponse((res) =>
      res.request().method() === 'PATCH' && /\/api\/v1\/tickets\/[^/]+$/.test(new URL(res.url()).pathname));
    await input.press('Enter');
    expect((await saved).ok()).toBe(true);
  }
}
