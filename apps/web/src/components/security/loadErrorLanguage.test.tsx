import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { applyLocale } from '@/lib/i18n';
import { HttpError } from '@/lib/httpError';
import { useAuthStore } from '@/stores/auth';
import DetectionRulesPage from './detectionRules/DetectionRulesPage';
import RuleSetEditor from './detectionRules/RuleSetEditor';
import SecurityPolicyEditor from './SecurityPolicyEditor';
import { useSummaryRead } from './securityDeviceList';

const noop = () => {};
const fails = async () => { throw new HttpError(503, 'Down'); };
function Summary() {
  const { error } = useSummaryRead('scope', fails, 'test');
  return <p>{error}</p>;
}
const SERVER = { en: 'Server error — please try again later.', de: 'Serverfehler – bitte versuchen Sie es später erneut.' };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }] } } as never);
  fetchWithAuth.mockResolvedValue({
    ok: false, status: 503, statusText: 'Down', json: async () => ({}), text: async () => '{}',
  } as unknown as Response);
});
afterEach(async () => { await applyLocale('en'); vi.restoreAllMocks(); });

describe('a failed read of a security page, when the language comes after it', () => {
  it.each([
    ['the detection rules', () => <DetectionRulesPage />],
    ['a rule set', () => <RuleSetEditor setId="set-1" tab="rules" onTabChange={noop} onImported={noop} onChanged={noop} onDeleted={noop} />],
    ['a security policy', () => <SecurityPolicyEditor policyId="p-1" />],
    ['the totals', () => <Summary />],
  ])('%s: it is said in that language', async (_name, page) => {
    render(page());
    expect(await screen.findByText(SERVER.en)).toBeInTheDocument();
    await act(() => applyLocale('de-DE'));
    expect(screen.getByText(SERVER.de)).toBeInTheDocument();
    expect(screen.queryByText(SERVER.en)).toBeNull();
  });

  it('a security policy that could not be saved: it is said in that language', async () => {
    render(<SecurityPolicyEditor />);
    fireEvent.click(screen.getByText('Save policy'));
    expect(await screen.findByText(SERVER.en)).toBeInTheDocument();
    await act(() => applyLocale('de-DE'));
    expect(screen.getByText(SERVER.de)).toBeInTheDocument();
  });
});
