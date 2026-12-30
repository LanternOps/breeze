/** The placeholder of a record looks like the header that will replace it. */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { RecordPage } from './RecordPage';
import { RecordState } from './RecordState';

const home = { href: '/things', label: 'Back to things' };
const later = () => act(() => void vi.advanceTimersByTime(1000));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('is a card on a page that RecordPage draws', () => {
  render(
    <RecordPage<{ id: string }>
      kind="site" id="s-1" object="site" home={home} testId="rec" record={null} status="loading" tabs={() => []}
      header={() => ({ title: 'Depot', scope: { orgId: 'org-1' }, actions: [] })}
      breadcrumbs={() => []}
    />,
  );
  later();
  expect(screen.getByTestId('rec-skeleton-header')).toHaveClass('border', 'bg-card');
});

it('is none for a page with a header of its own, unless it asks', () => {
  const view = render(<RecordState id="r-1" object="run" home={home} status="loading" testId="run" />);
  later();
  expect(screen.getByTestId('run-skeleton-header')).not.toHaveClass('border');
  view.unmount();
  render(<RecordState id="r-1" object="run" home={home} status="loading" framed testId="run" />);
  later();
  expect(screen.getByTestId('run-skeleton-header')).toHaveClass('border', 'bg-card');
});
