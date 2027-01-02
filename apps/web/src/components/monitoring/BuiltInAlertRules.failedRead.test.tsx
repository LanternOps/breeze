import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { alertsPerson } from './ruleListTestKit';
import BuiltInAlertRules from './BuiltInAlertRules';

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const RULE = { id: 'rule-patch', name: 'Patch job failures', orgId: 'org-1', isActive: true, systemManaged: true };

describe('BuiltInAlertRules when the read fails', () => {
  beforeEach(() => {
    window.location.hash = '';
    useAuthStore.setState(alertsPerson());
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Acme Dental' }] } as never);
    request.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(json({}, 500))],
  ])('%s is said with Retry, which reads once and keeps focus in the section', async (_name, fail) => {
    request.mockImplementationOnce(fail);
    render(<BuiltInAlertRules orgId="org-1" />);
    await screen.findByText('Failed to load built-in alerts');

    let answer!: (res: Response) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);

    answer(json({ data: [RULE] }));
    expect(await screen.findByTestId('builtin-rules-table-row-rule-patch')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load built-in alerts')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('builtin-alert-rules')).toContainElement(document.activeElement as HTMLElement));
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    request.mockResolvedValue(json({ error: 'Forbidden' }, 403));
    render(<BuiltInAlertRules orgId="org-1" />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
