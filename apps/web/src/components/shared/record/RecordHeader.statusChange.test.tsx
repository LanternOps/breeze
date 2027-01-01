/** A status that changes while the record is open is read out; the first one is not. */
import { act, render, screen } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { RecordHeader } from './RecordHeader';

const at = (label: string | undefined, id = 'p') => (
  <RecordHeader
    kind="policy"
    id={id}
    record={{}}
    spec={{ title: 'Baseline', scope: { orgId: null }, actions: [], status: label ? { label, role: 'info' } : undefined }}
    can={() => true}
    testId="rec"
  />
);
const said = () => document.querySelector('[data-status-change]')!.textContent;

beforeEach(async () => { await i18n.changeLanguage('en'); });
afterEach(async () => { await i18n.changeLanguage('en'); });

it('says nothing at the first load, then each new status', () => {
  const { rerender } = render(at('Running'));
  const region = document.querySelector('[data-status-change]');
  expect(region).toHaveAttribute('aria-live', 'polite');
  expect(said()).toBe('');
  rerender(at('Running'));
  expect(said()).toBe('');
  rerender(at('Waiting'));
  expect(said()).toBe('Waiting');
  rerender(at('Completed'));
  expect(said()).toBe('Completed');
  // The same element all along: a region that comes with its words is not read.
  expect(document.querySelector('[data-status-change]')).toBe(region);
});

it('a status that appears is read, one that goes is not', () => {
  const { rerender } = render(at(undefined));
  rerender(at('Paused'));
  expect(said()).toBe('Paused');
  rerender(at(undefined));
  expect(said()).toBe('');
});

it('the next record is a first load again', () => {
  const { rerender } = render(at('Running'));
  rerender(at('Completed', 'q'));
  expect(said()).toBe('');
});

it('the same status in another language is no change', async () => {
  function Page() {
    const { i18n: current } = useTranslation();
    return at(current.language === 'de-DE' ? 'Läuft' : 'Running');
  }
  render(<Page />);
  await act(async () => { await i18n.changeLanguage('de-DE'); });
  expect(screen.getByTestId('rec-status')).toHaveTextContent('Läuft');
  expect(said()).toBe('');
});
