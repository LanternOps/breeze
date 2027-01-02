
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: Object.assign(vi.fn(), { getState: () => ({ user: null }), subscribe: vi.fn() }) }));
import { i18n, loadLocale } from '@/lib/i18n';

import { newTabTitle } from '../../stores/workspaceStore';
import WorkspaceTabBar from './WorkspaceTabBar';

afterEach(async () => { await i18n.changeLanguage('en'); });

const tab = (title: string, isTitleCustom = false) => ({ id: title, title, isTitleCustom, sessionId: null, unreadCount: 0, hasApprovalPending: false, isStreaming: false });

it('a tab without a title of its own is named in the language of the page', async () => {
  await loadLocale('de-DE');
  await i18n.changeLanguage('de-DE');
  render(
    <WorkspaceTabBar
      tabs={[tab('New Chat'), tab('Printer trouble')] as never}
      activeTabId="New Chat"
      onSelectTab={vi.fn()} onCloseTab={vi.fn()} onRenameTab={vi.fn()} onNewTab={vi.fn()} onOpenPast={vi.fn()}
    />,
  );
  expect(newTabTitle({ title: 'New Chat', isTitleCustom: false })).not.toBe('New Chat');
  expect(screen.getAllByText(newTabTitle({ title: 'New Chat', isTitleCustom: false })).length).toBeGreaterThan(0);
  expect(screen.getByText('Printer trouble')).toBeInTheDocument();
  expect(newTabTitle({ title: 'New Chat', isTitleCustom: true })).toBe('New Chat');
});
