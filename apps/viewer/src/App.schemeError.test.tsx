import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ schemeError: null as string | null }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => (command === 'get_scheme_registration_error' ? mocks.schemeError : null)),
}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main', listen: async () => () => {}, close: async () => {} }),
}));
vi.mock('./components/UpdateIndicator', () => ({ default: () => null }));
vi.mock('./components/QuitConfirm', () => ({ QuitConfirm: () => null }));

import App from './App';

async function show(schemeError: string | null) {
  mocks.schemeError = schemeError;
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => { root.render(<App />); });
  return { container, close: () => act(() => root.unmount()) };
}

it('says what to do when the links could not be registered, with the technical text below it', async () => {
  const { container, close } = await show('lsregister failed with status 1');
  const paragraphs = [...container.querySelectorAll('p')].map((p) => p.textContent ?? '');
  const next = paragraphs.findIndex((text) => /close this window and open breeze viewer again/i.test(text));
  const technical = paragraphs.findIndex((text) => text.includes('lsregister failed with status 1'));
  expect(next).toBeGreaterThanOrEqual(0);
  expect(paragraphs[next]).toMatch(/install it again/i);
  expect(paragraphs[next]).toContain('Connect Desktop');
  expect(paragraphs[next]).toMatch(/send the text below to your administrator/i);
  expect(technical).toBeGreaterThan(next);
  close();
});

it('shows neither when the links are registered', async () => {
  const { container, close } = await show(null);
  expect(container.textContent).toContain('Breeze Viewer is ready');
  expect(container.textContent).not.toMatch(/install it again/i);
  close();
});
