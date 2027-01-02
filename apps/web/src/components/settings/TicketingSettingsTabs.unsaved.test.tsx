import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/authScope', () => ({
  loginPathWithNext: () => '/login',
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => false }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, useAuthStore: () => undefined }));
vi.mock('./TicketStatusesTab', () => ({ default: () => <div data-testid="stub-statuses" /> }));
vi.mock('./TicketPrioritiesTab', () => ({ default: () => null }));
vi.mock('./TicketCategoriesPage', () => ({ default: () => null }));
vi.mock('./TicketRoutingTab', () => ({ default: () => null }));
vi.mock('./TicketFormsCard', () => ({ default: () => null }));
vi.mock('./InboundEmailCard', () => ({ default: () => null }));
vi.mock('./M365MailboxCard', () => ({ default: () => null }));
vi.mock('./GmailMailboxCard', () => ({ default: () => null }));
vi.mock('./ImapMailboxCard', () => ({ default: () => null }));
vi.mock('./CannedResponsesCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistTemplatesPage', () => ({ default: () => null }));
vi.mock('./TimeTrackingSettingsCard', () => ({ default: () => null }));

import TicketingSettingsTabs from './TicketingSettingsTabs';
import { asksBeforeLeaving } from './unsavedFormsFixture';

const LINE = 'An AI assistant answers routine requests; reply to reach a person.';

describe('TicketingSettingsTabs: unsaved edits on the Email tab', () => {
  beforeEach(() => {
    window.location.hash = '#email';
    fetchWithAuth.mockReset().mockImplementation(async () => ({
      ok: true, status: 200, json: async () => ({ data: { aiReplies: { line: LINE } } }),
    }));
  });
  afterEach(() => {
    window.location.hash = '';
  });
  const type = async (value: string) =>
    fireEvent.change(await screen.findByTestId('ai-reply-disclosure-line'), { target: { value } });

  it('asks before another page, not once the text is put back', async () => {
    render(<TicketingSettingsTabs />);
    await type(`${LINE} More.`);
    expect(asksBeforeLeaving()).toBe(true);
    await type(LINE);
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('asks before another tab, and stays when that is refused', async () => {
    render(<TicketingSettingsTabs />);
    await type(`${LINE} More.`);
    fireEvent.click(screen.getByTestId('ticketing-tab-statuses'));
    await screen.findByTestId('settings-discard-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('ai-reply-disclosure-line')).toHaveValue(`${LINE} More.`);
    expect(window.location.hash).toBe('#email');

    fireEvent.click(screen.getByTestId('ticketing-tab-statuses'));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(await screen.findByTestId('stub-statuses')).toBeInTheDocument();
    expect(window.location.hash).toBe('#statuses');
  });
});
