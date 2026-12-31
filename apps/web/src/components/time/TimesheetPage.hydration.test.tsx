import { act } from '@testing-library/react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => false }) }));
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me' }, tokens: null };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: vi.fn(async (url: string) => ({
      ok: true, status: 200,
      json: async () => ({ data: url === '/users' ? [{ id: 'u-1', name: 'Sam', email: 's@example.com' }] : null }),
    })),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TimesheetPage from './TimesheetPage';
import { applyLocale } from '../../lib/i18n';

let root: Root | undefined;
afterEach(async () => {
  act(() => root?.unmount());
  localStorage.clear();
  await applyLocale('en');
});

it('hydrates without a mismatch in another language, then shows the whole label in it', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  host.innerHTML = renderToString(<TimesheetPage />); // the server: English, no stored language
  const label = () => host.querySelector('[data-testid="timesheet-week-label"]')!.textContent!;
  expect(label()).toMatch(/^Week of [A-Z][a-z]+ \d+, \d{4}$/);

  localStorage.setItem('breeze.locale', 'de-DE');
  const errors: unknown[] = [];
  await act(async () => { root = hydrateRoot(host, <TimesheetPage />, { onRecoverableError: (e) => errors.push(e) }); });
  expect(errors).toEqual([]);

  await act(async () => { await applyLocale('de-DE'); });
  expect(label()).toMatch(/^Woche von \d+\. \S+ \d{4}$/);

  // The forms plugin pads a select: at this height the text has room only without it.
  expect(host.querySelector('[data-testid="timesheet-tech-select"]')).toHaveClass('py-0');
});
