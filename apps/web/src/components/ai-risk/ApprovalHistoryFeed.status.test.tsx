import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';
import { i18n, loadLocale } from '@/lib/i18n';
import ApprovalHistoryFeed from './ApprovalHistoryFeed';
import type { ActionRequest, ToolExecution } from './AiRiskDashboard';

const execution = (status: string): ToolExecution => ({
  id: `exec-${status}`, sessionId: 'sess-1', toolName: 'run_script', status, toolInput: {}, approvedBy: null, approvedAt: null,
  durationMs: null, errorMessage: null, createdAt: '2026-12-20T00:00:00Z', completedAt: null, intentId: null, tempPasswordState: null,
});
const badge = (status: string) => {
  const { unmount } = render(<ApprovalHistoryFeed executions={[execution(status)]} />);
  const el = screen.getByTestId('ai-risk-status');
  const seen = { text: el.textContent, look: el.className, icon: el.querySelector('svg')?.getAttribute('class') };
  unmount();
  return seen;
};

describe('ApprovalHistoryFeed in German', () => {
  it('names the tool of an execution and of a request in German', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      const request = {
        id: 'r1', toolName: 'manage_patches', status: 'completed', errorMessage: null, createdAt: '2026-12-20T00:00:00Z',
      } as unknown as ActionRequest;
      render(<ApprovalHistoryFeed executions={[{ ...execution('completed'), toolName: 'query_devices' }]} requests={[request]} />);
      expect(screen.getByText('Patches verwalten')).toBeInTheDocument();
      expect(screen.getByText('Geräte abfragen')).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});

describe('ApprovalHistoryFeed status', () => {
  it('shows an action that is still running as running, not as one that waits', () => {
    const waiting = badge('pending');
    const running = badge('executing');
    expect(running.text).toBe('Executing');
    expect(running.look).not.toBe(waiting.look);
    expect(running.icon).not.toBe(waiting.icon);
  });

  it('does not show a status it does not know as one that waits', () => {
    const waiting = badge('pending');
    const unknown = badge('something_new');
    expect(unknown.look).not.toBe(waiting.look);
    expect(unknown.icon).not.toBe(waiting.icon);
  });

  it('names a call the platform stopped in words', () => {
    expect(badge('refused').text).toBe('Stopped');
  });

  it.each(['approved', 'executing', 'completed', 'rejected', 'refused', 'expired', 'cancelled', 'failed', 'pending'])(
    'the mark of %s is readable in light and dark',
    (status) => expectReadable(status, badge(status).look, [], PANE_BASES),
  );
});
