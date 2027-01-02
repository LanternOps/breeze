import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AiAgentImpactCounters, ImpactWeights } from '@breeze/shared';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import ImpactWeightsDrawer from './ImpactWeightsDrawer';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const effective = { alertJudged: 90, noiseFlagged: 240, ticketTriaged: 360, draftSent: 300, fixExecuted: 900, narrativeDelivered: 1800 } as ImpactWeights;
const onClose = vi.fn();
const show = (open = true, weights = effective) => (
  <ImpactWeightsDrawer open={open} effective={weights} overrides={null} counters={{} as AiAgentImpactCounters} onClose={onClose} onSaved={() => {}} />
);
const win = { named: "Edit time-saved weights", onClose };
const minutes = () => screen.getByTestId('ai-impact-weight-alertJudged');

it('asks before changed minutes are lost, not for a field that was only looked at', async () => {
  const view = render(show());
  fireEvent.change(minutes(), { target: { value: '1.50' } });
  expectClosesFreely(win);
  fireEvent.change(minutes(), { target: { value: '4' } });
  // The page reads its figures again behind the open drawer.
  view.rerender(show(true, { ...effective, alertJudged: 240 }));
  await expectAsks(win);
  view.rerender(show(false));
  expect(pageAsks()).toBe(false);
  view.rerender(show());
  expectClosesFreely(win);
});

it('stays while it saves', () => {
  vi.mocked(fetchWithAuth).mockReturnValue(new Promise(() => {}));
  render(show());
  fireEvent.change(minutes(), { target: { value: '4' } });
  fireEvent.click(screen.getByTestId('ai-impact-weights-save'));
  expectStays(win);
});
