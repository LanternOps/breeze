/** What every list must do when its read fails; run by the read-state tests of the security pages. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it, type Mock } from 'vitest';
import { FAULTS, reads, refuse, serve, type Handler } from './readStatesTestKit';

export interface FailedReadCase {
  name: string;
  el: () => ReactElement;
  /** Prefix of the URL that fails. */
  url: string;
  /** The reads beside it, which work. */
  others?: Record<string, Handler>;
  /** `<id>-error`, `<id>-error-retry`, `<id>-denied`. */
  id: string;
  full: Handler;
  /** A text of the content that `full` gives. */
  shown: string;
  /** What the page says when there is nothing: it may not stand under a failure. */
  empty: RegExp;
  /** How many reads of `url` a Retry sends: more than one when the page counts apart from its list. */
  readsAgain?: number;
}

export function describeFailedReads(fetchWithAuth: Mock, cases: FailedReadCase[]): void {
  describe.each(cases)('$name', ({ el, url, others, id, full, shown, empty, readsAgain = 1 }) => {
    it.each(FAULTS)('shows only the failure after %s; Retry reads again and keeps the focus', async (_name, fault) => {
      const routes: Record<string, Handler> = { ...others, [url]: fault };
      serve(fetchWithAuth, routes);
      render(el());
      const retry = await screen.findByTestId(`${id}-error-retry`);
      expect(screen.queryByText(empty)).toBeNull();
      expect(screen.queryByRole('table')).toBeNull();
      const before = reads(fetchWithAuth, url);
      routes[url] = full;
      retry.focus();
      fireEvent.click(retry);
      expect((await screen.findAllByText(shown)).length).toBeGreaterThan(0);
      expect(screen.queryByTestId(`${id}-error`)).toBeNull();
      expect(reads(fetchWithAuth, url)).toBe(before + readsAgain);
      await waitFor(() => expect(document.body).not.toHaveFocus());
    });

    it('says that access is missing, without a Retry', async () => {
      serve(fetchWithAuth, { ...others, [url]: refuse });
      render(el());
      expect(await screen.findByTestId(`${id}-denied`)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
      expect(screen.queryByText(empty)).toBeNull();
      expect(screen.queryByRole('table')).toBeNull();
    });
  });
}
