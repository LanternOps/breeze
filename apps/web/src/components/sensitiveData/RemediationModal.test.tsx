import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() }));

import RemediationModal from './RemediationModal';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (data: unknown, status = 202) =>
  fetchMock.mockResolvedValue({ ok: status < 400, status, json: async () => ({ data }) } as unknown as Response);

const queued = (findingId: string) => ({ findingId, commandId: `c-${findingId}` });
const failed = (findingId: string, error: string) => ({ findingId, error });

async function quarantine(findingIds: string[]) {
  render(
    <RemediationModal
      findingIds={findingIds}
      findingLabels={{ f1: 'C:\\a.txt', f2: 'C:\\b.txt' }}
      onClose={() => {}}
      onComplete={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Quarantine/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  return screen.findByTestId('remediation-result');
}

describe('RemediationModal result', () => {
  beforeEach(() => fetchMock.mockReset());

  it('is no success when every removal failed, and names each finding with its reason', async () => {
    answer({ queued: [], failed: [failed('f1', 'Device is offline'), failed('f9', 'Device not found')], updated: 2 }, 200);
    const box = await quarantine(['f1', 'f9']);
    expect(box).toHaveAttribute('data-outcome', 'failed');
    expect(box.className).not.toMatch(/success/);
    expect(box.innerHTML).not.toMatch(/success/);
    expect(box).toHaveTextContent('Nothing was queued');
    const rows = screen.getAllByTestId('remediation-failed-row').map((row) => row.textContent);
    expect(rows).toEqual(['C:\\a.txtDevice is offline', 'f9Device not found']);
    // The API counts every finding it looked at as updated: not an outcome.
    expect(box).not.toHaveTextContent(/updated/);
  });

  it('says how many were queued of how many when some failed, without a green box', async () => {
    answer({ queued: [queued('f1')], failed: [failed('f2', 'Device is offline')], updated: 2 });
    const box = await quarantine(['f1', 'f2']);
    expect(box).toHaveAttribute('data-outcome', 'partial');
    expect(box.className).not.toMatch(/success/);
    expect(box).toHaveTextContent('Queued: 1 of 2');
    expect(screen.getAllByTestId('remediation-failed-row')).toHaveLength(1);
    expect(box).toHaveTextContent('C:\\b.txtDevice is offline');
  });

  it('is a success when all were queued', async () => {
    answer({ queued: [queued('f1'), queued('f2')], failed: [], updated: 2 });
    const box = await quarantine(['f1', 'f2']);
    expect(box).toHaveAttribute('data-outcome', 'success');
    expect(box.className).toMatch(/success/);
    expect(box).toHaveTextContent('Queued: 2 of 2');
    expect(screen.queryByTestId('remediation-failed-row')).toBeNull();
  });

  it('counts a selected finding the answer does not mention as not queued', async () => {
    answer({ queued: [queued('f1')], failed: [], updated: 1 });
    const box = await quarantine(['f1', 'f2']);
    expect(box).toHaveAttribute('data-outcome', 'partial');
    expect(box).toHaveTextContent('Queued: 1 of 2');
  });

  it('a status change still reports how many findings were updated', async () => {
    answer({ queued: [], failed: [], updated: 2 }, 200);
    render(<RemediationModal findingIds={['f1', 'f2']} onClose={() => {}} onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Accept Risk/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const box = await screen.findByTestId('remediation-result');
    expect(box).toHaveAttribute('data-outcome', 'success');
    expect(box).toHaveTextContent('2 finding(s) updated');
    expect(box).not.toHaveTextContent(/Queued/);
  });
});

describe('RemediationModal secure delete', () => {
  beforeEach(() => fetchMock.mockReset());

  const toApproval = () => {
    render(<RemediationModal findingIds={['f1']} onClose={() => {}} onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Secure Delete/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.queryByLabelText('Approval Token')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  };

  it('says who has the approval token, beside its field', () => {
    toApproval();
    expect(screen.getByLabelText('Approval Token')).toHaveAccessibleDescription(/Ask the person who runs your Breeze server/);
  });

  it('sends the same request as before: confirmed, with the token that was typed', async () => {
    answer({ queued: [queued('f1')], failed: [], updated: 1 });
    toApproval();
    fireEvent.change(screen.getByLabelText('Approval Token'), { target: { value: 'typed-by-hand' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Secure Delete' }));
    await screen.findByTestId('remediation-result');
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({
      findingIds: ['f1'], action: 'secure_delete', confirm: true, secondApprovalToken: 'typed-by-hand',
    });
  });
});
