import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '../../../lib/i18n';
import { Dialog } from '../Dialog';
import { Drawer } from '../Drawer';
import { ErrorState } from './ErrorState';
import { LoadingState } from './LoadingState';
import { StateRegion } from './StateRegion';

type View = 'error' | 'busy' | 'refused' | 'loading' | 'content' | 'plain';

function Page({ view, onRetry = () => {} }: { view: View; onRetry?(): void }) {
  return (
    <>
      <button type="button">outside</button>
      <StateRegion label="Alerts">
        {view === 'loading' && <LoadingState layout="block" testId="l" />}
        {(view === 'error' || view === 'busy') && <ErrorState testId="e" onRetry={onRetry} busy={view === 'busy'} />}
        {view === 'refused' && <ErrorState testId="e" title="Refused" />}
        {view === 'content' && <h2>Three alerts</h2>}
        {view === 'plain' && <p>Three alerts</p>}
      </StateRegion>
    </>
  );
}

const region = () => screen.getByRole('group', { name: 'Alerts' });

/** Shows the error, presses Retry from the keyboard's place, and returns a way to the next view. */
async function retryFrom() {
  const { rerender } = render(<Page view="error" />);
  const retry = screen.getByTestId('e-retry');
  retry.focus();
  fireEvent.click(retry);
  return async (view: View) => {
    await act(async () => rerender(<Page view={view} />));
  };
}

describe('StateRegion', () => {
  it('shows the loading state at once after Retry, and only then', async () => {
    const show = await retryFrom();
    await show('loading');
    expect(screen.getByTestId('l')).toBeInTheDocument();
    await show('content');
    await show('loading');
    expect(screen.queryByTestId('l')).toBeNull();
  });

  it('keeps focus in the region while it loads, then on its heading', async () => {
    const show = await retryFrom();
    await show('loading');
    expect(region()).toHaveFocus();
    await show('content');
    expect(screen.getByRole('heading', { name: 'Three alerts' })).toHaveFocus();
  });

  it('keeps focus on the region when the content has no heading', async () => {
    const show = await retryFrom();
    await show('loading');
    await show('plain');
    expect(region()).toHaveFocus();
  });

  it('puts focus back on Retry when the read fails again, or on the title without one', async () => {
    const show = await retryFrom();
    await show('loading');
    await show('error');
    expect(screen.getByTestId('e-retry')).toHaveFocus();
    fireEvent.click(screen.getByTestId('e-retry'));
    await show('loading');
    await show('refused');
    expect(screen.getByText('Refused')).toHaveFocus();
  });

  it('leaves focus on the button while it is busy, and takes no second click', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<Page view="error" onRetry={onRetry} />);
    const retry = screen.getByTestId('e-retry');
    retry.focus();
    fireEvent.click(retry);
    await act(async () => rerender(<Page view="busy" onRetry={onRetry} />));
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => rerender(<Page view="content" onRetry={onRetry} />));
    expect(screen.getByRole('heading', { name: 'Three alerts' })).toHaveFocus();
  });

  it('does not take focus from a user who has moved on', async () => {
    const show = await retryFrom();
    await show('loading');
    act(() => screen.getByRole('button', { name: 'outside' }).focus());
    await show('content');
    expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus();
  });

  it('is a named group only while it holds focus', async () => {
    const show = await retryFrom();
    expect(screen.queryByRole('group')).toBeNull();
    await show('loading');
    const held = region();
    act(() => screen.getByRole('button', { name: 'outside' }).focus());
    expect(screen.queryByRole('group')).toBeNull();
    expect(held).not.toHaveAttribute('tabindex');
  });

  it('does not touch focus when a read ends without a Retry', async () => {
    const { rerender } = render(<Page view="loading" />);
    await act(async () => rerender(<Page view="content" />));
    expect(document.body).toHaveFocus();
  });

  // The window takes back a focus that is lost, and is then outside the region.
  describe.each([['a dialog', Dialog], ['a drawer', Drawer]] as const)('in %s', (_what, Window) => {
    async function retryInWindow() {
      const at = (view: View) => <Window open onClose={() => {}} title="Setup"><div tabIndex={0} data-testid="scroller"><Page view={view} /></div></Window>;
      const { rerender } = render(at('error'));
      const retry = screen.getByTestId('e-retry');
      // After the first focus of the window, which comes with the next frame.
      await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
      retry.focus();
      fireEvent.click(retry);
      const show = async (view: View) => { await act(async () => rerender(at(view))); };
      await show('loading');
      return show;
    }

    it('keeps focus in the region while it loads, then on Retry or on its content', async () => {
      const show = await retryInWindow();
      expect(region()).toHaveFocus();
      await show('error');
      expect(screen.getByTestId('e-retry')).toHaveFocus();
      fireEvent.click(screen.getByTestId('e-retry'));
      await show('loading');
      await show('content');
      expect(screen.getByRole('heading', { name: 'Three alerts' })).toHaveFocus();
    });

    it('leaves the focus on a part around the region that the person went to', async () => {
      const show = await retryInWindow();
      act(() => screen.getByTestId('scroller').focus());
      expect(screen.getByTestId('scroller')).toHaveFocus();
      await show('content');
      expect(screen.getByTestId('scroller')).toHaveFocus();
    });

    it('does not take focus from a person who has moved on', async () => {
      const show = await retryInWindow();
      act(() => screen.getByRole('button', { name: 'outside' }).focus());
      await show('content');
      expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus();
    });
  });
});
