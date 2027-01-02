import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { WispTrustPromotionDto } from '@breeze/shared';
import promotedFixture from '@/lib/__fixtures__/wispTrust/report-promoted.json';
import { pageAsks } from '@/lib/__tests__/windowAsks';
import { fetchWithAuth } from '../../stores/auth';
import WispTrustPromotion from './WispTrustPromotion';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const REASON = 'wisp-trust-promotion-remove-reason';
const QUESTION = 'settings-discard-dialog';
const panel = () => screen.getByTestId('wisp-trust-promotion-remove-dialog').closest<HTMLElement>('[role="dialog"]')!;
const WAYS: [string, () => void][] = [
  ['Escape', () => { fireEvent.keyDown(panel(), { key: 'Escape' }); }],
  ['a press beside the window', () => { fireEvent.click(panel().parentElement!); }],
  ['Cancel', () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-cancel')); }],
];

it('asks before the typed reason is lost, stays on the way, and holds nothing once the promotion is removed', async () => {
  const promotion = promotedFixture.body.data.operations[0]!.promotion as unknown as WispTrustPromotionDto;
  render(<WispTrustPromotion orgId="o1" promotion={promotion} canWrite onChanged={() => {}} />);
  const open = () => fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
  const type = () => fireEvent.change(screen.getByTestId(REASON), { target: { value: 'The service was moved.' } });
  for (const [name, leave] of WAYS) {
    open();
    leave();
    expect(screen.queryByTestId(REASON), `${name} closes an empty window`).toBeNull();
    open();
    type();
    expect(pageAsks()).toBe(true);
    leave();
    expect(screen.queryByTestId(QUESTION), `${name} asks`).not.toBeNull();
    expect(screen.getByTestId(REASON)).toHaveValue('The service was moved.');
    await act(async () => { fireEvent.click(screen.getByTestId('settings-discard-confirm')); });
    expect(screen.queryByTestId(REASON)).toBeNull();
    expect(pageAsks()).toBe(false);
  }
  let answer!: (r: Response) => void;
  vi.mocked(fetchWithAuth).mockReturnValue(new Promise((r) => { answer = r; }));
  open();
  type();
  fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-confirm'));
  for (const [, leave] of WAYS) leave();
  expect(screen.getByTestId(REASON)).toBeInTheDocument();
  expect(screen.queryByTestId(QUESTION)).toBeNull();
  await act(async () => { answer({ ok: true, status: 200, json: async () => ({ revoked: true }) } as Response); });
  expect(screen.queryByTestId(REASON)).toBeNull();
  expect(pageAsks()).toBe(false);
});
