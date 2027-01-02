import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));

import { useAllowlistConfirm, type AllowlistQuestion } from './useAllowlistConfirm';

const response = (data: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => ({ data }) }) as unknown as Response;
const allowlist = (over: Record<string, unknown> = {}) => ({
  name: 'Approved apps',
  mode: 'allowlist',
  isActive: true,
  enforceMode: true,
  remediationOptions: { autoUninstall: true },
  rules: { software: [{ name: 'a' }, { name: 'b' }] },
  ...over,
});

const answer = vi.fn();

function Harness({ question }: { question: Partial<AllowlistQuestion> }) {
  const { confirm, dialog } = useAllowlistConfirm();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          void confirm({
            softwarePolicyId: 'sw-1',
            readImpact: async () => ({ count: 3, atLeast: false }),
            confirmLabel: 'Save',
            ...question,
          }).then(answer)
        }
      >
        ask
      </button>
      {dialog}
    </>
  );
}

const ask = (question: Partial<AllowlistQuestion> = {}) => {
  render(<Harness question={question} />);
  fireEvent.click(screen.getByText('ask'));
};
const effect = () => screen.findByTestId('allowlist-confirm-effect');
const confirmButton = () => screen.getByTestId('allowlist-confirm');

describe('useAllowlistConfirm (#3381)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    fetchWithAuth.mockReset();
    answer.mockReset();
    fetchWithAuth.mockResolvedValue(response(allowlist()));
  });

  it.each([
    ['a blocklist', allowlist({ mode: 'blocklist' })],
    ['an audit policy', allowlist({ mode: 'audit' })],
    ['an allowlist that allows unlisted software', allowlist({ rules: { software: [], allowUnknown: true } })],
    ['an inactive software policy', allowlist({ isActive: false })],
  ])('goes ahead without asking for %s', async (_label, policy) => {
    fetchWithAuth.mockResolvedValue(response(policy));
    ask();
    await waitFor(() => expect(answer).toHaveBeenCalledWith(true));
    expect(screen.queryByTestId('allowlist-confirm')).toBeNull();
  });

  it('goes ahead without asking when no device is reached or no software policy is linked', async () => {
    ask({ readImpact: async () => ({ count: 0, atLeast: false }) });
    await waitFor(() => expect(answer).toHaveBeenCalledWith(true));
    expect(screen.queryByTestId('allowlist-confirm')).toBeNull();
  });

  it('says software will be uninstalled, with the count and the size of the list', async () => {
    ask();
    expect(await effect()).toHaveTextContent('Software that is not on Approved apps will be uninstalled from up to 3 devices.');
    expect(screen.getByText('The list allows 2 titles.')).toBeInTheDocument();
    expect(screen.queryByTestId('allowlist-confirm-count')).toBeNull();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(answer).toHaveBeenCalledWith(true));
  });

  it('asks for the count from 10 devices', async () => {
    ask({ readImpact: async () => ({ count: 12, atLeast: true }) });
    expect(await effect()).toHaveTextContent('from at least 12 devices');
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirmButton());
    expect(answer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('allowlist-confirm-count'), { target: { value: '12' } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(answer).toHaveBeenCalledWith(true));
  });

  it.each([
    ['enforcement off', { enforceMode: false }],
    ['automatic uninstall off', { remediationOptions: { autoUninstall: false } }],
  ])('with %s, says software is only reported, and asks for no count', async (_label, over) => {
    fetchWithAuth.mockResolvedValue(response(allowlist(over)));
    ask({ readImpact: async () => ({ count: 50, atLeast: false }) });
    expect(await effect()).toHaveTextContent('will be reported as unauthorized on up to 50 devices. Nothing is removed automatically.');
    expect(screen.queryByTestId('allowlist-confirm-count')).toBeNull();
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'false');
  });

  it.each([
    ['the software policy read fails', () => fetchWithAuth.mockResolvedValue(response(null, false)), 'sw-1'],
    ['the link could not be read', () => undefined, undefined],
  ])('treats it as uninstalling when %s', async (_label, arrange, softwarePolicyId) => {
    arrange();
    ask({ softwarePolicyId });
    expect(await effect()).toHaveTextContent('Software that is not on this software policy will be uninstalled');
    expect(screen.getByTestId('allowlist-confirm-unread')).toBeInTheDocument();
  });

  it('cannot be confirmed while the count is unreadable; Try again reads it', async () => {
    const readImpact = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ count: 2, atLeast: false });
    ask({ readImpact });
    await effect();
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { fireEvent.click(screen.getByTestId('allowlist-confirm-retry')); });
    expect(await effect()).toHaveTextContent('from up to 2 devices');
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'false');
  });

  it('answers false on Cancel', async () => {
    ask();
    await effect();
    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(answer).toHaveBeenCalledWith(false));
  });
});
