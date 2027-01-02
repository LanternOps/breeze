/** The form of a new script is drawn on the server, which does not know the language of the browser. */
import { act } from '@testing-library/react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import ScriptEditPage from './ScriptEditPage';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
vi.mock('@/lib/monacoLoader', () => ({ configureMonacoLoader: async () => undefined }));
vi.mock('@monaco-editor/react', () => ({ default: () => <div data-testid="editor" /> }));

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  localStorage.removeItem('breeze.locale');
  document.body.innerHTML = '';
});

describe('a new script, drawn on the server', () => {
  it.each(['en', 'de-DE', 'fr-FR', 'tr-TR'])('%s: the browser takes the same form over, and then writes the time as the language does', async (locale) => {
    fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ data: [], pagination: { total: 0 } })));
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
    const host = document.body.appendChild(document.createElement('div'));
    host.innerHTML = renderToString(<ScriptEditPage />);
    const name = host.querySelector('input');
    expect(name).not.toBeNull();

    localStorage.setItem('breeze.locale', locale);
    const problems: string[] = [];
    await act(async () => { root = hydrateRoot(host, <ScriptEditPage />, { onRecoverableError: (error) => problems.push(String(error)) }); });
    expect(problems).toEqual([]);
    // The same field, not one drawn anew.
    expect(host.querySelector('input')).toBe(name);
    const time = new Intl.NumberFormat(locale, { style: 'unit', unit: 'second', unitDisplay: 'narrow' }).format(300);
    expect(host.textContent).toContain(time);
  });
});
