import { fireEvent, screen } from '@testing-library/react';
import { StrictMode, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { hydrateFromServer } from '@/__tests__/hydrateFromServer';
import { stashScriptDraft, type ScriptDraftHandoff } from '@/lib/scriptDraftHandoff';

// /scripts/new after a page load, with the real form: the server draws it
// without the draft, which only the browser has. React keeps the server's class
// when the first browser render asks for another, so the buttons of the systems
// showed the form without the draft while the form held the draft.

const { fetchWithAuthMock, loadEditor, scope, panels } = vi.hoisted(() => ({
  loadEditor: vi.fn(),
  fetchWithAuthMock: vi.fn(),
  scope: { current: { scope: 'organization', partnerId: null as string | null } },
  panels: [] as unknown[],
}));
vi.mock('@monaco-editor/react', () => ({ __esModule: true, default: () => <div data-testid="editor" />, loader: { config: vi.fn() } }));
vi.mock('@/lib/monacoLoader', () => ({ configureMonacoLoader: loadEditor }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: scope.current }),
}));
vi.mock('./ScriptAiPanel', async () => {
  const { useEffect } = await vi.importActual<typeof import('react')>('react');
  return {
    default: ({ bridge }: { bridge: { getFormValues(): unknown } }) => {
      useEffect(() => { panels.push(structuredClone(bridge.getFormValues())); }, []);
      return <div data-testid="assistant" />;
    },
  };
});

import ScriptEditPage from './ScriptEditPage';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useScriptAiStore } from '../../stores/scriptAiStore';

const KEY = 'breeze.scriptDraftHandoff';
const draft = (language: ScriptDraftHandoff['language']): ScriptDraftHandoff => ({ brief: 'Clear queue', language, title: 'Clear print queue', suggestionId: 's-1' });
const originalMatchMedia = window.matchMedia;
let page: Awaited<ReturnType<typeof hydrateFromServer>> | undefined;
let handedOver: (string | null)[];
let stopListening: () => void;

const open = async (ui: ReactElement, inBrowser?: () => void) => { page = await hydrateFromServer(ui, 1440, inBrowser); };
const SYSTEMS = { Windows: 'windows', macOS: 'macos', Linux: 'linux' } as const;
const systemButton = (name: string) => screen.getByRole('button', { name });
/** The systems whose button is drawn as chosen. */
const shown = () => Object.entries(SYSTEMS).filter(([name]) => systemButton(name).classList.contains('bg-primary')).map(([, os]) => os).sort();

beforeEach(() => {
  loadEditor.mockReset();
  loadEditor.mockResolvedValue(undefined);
  scope.current = { scope: 'organization', partnerId: null };
  panels.length = 0;
  handedOver = [];
  fetchWithAuthMock.mockImplementation(async (_url: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === 'POST' ? { id: 's-new' } : { data: [], pagination: { total: 0 } })));
  sessionStorage.clear();
  useScriptAiStore.setState({ panelOpen: false, draftInput: null });
  stopListening = useScriptAiStore.subscribe((s, prev) => { if (s.draftInput !== prev.draftInput) handedOver.push(s.draftInput); });
});
afterEach(() => {
  stopListening();
  page?.unmount();
  page = undefined;
  window.matchMedia = originalMatchMedia;
  useAuthStore.setState({ user: null });
  useOrgStore.setState({ organizations: [] });
});

describe('a new script opened from a draft', () => {
  const CASES = [
    ['bash', ['linux', 'macos']],
    ['python', ['linux', 'macos', 'windows']],
    ['powershell', ['windows']],
    ['cmd', ['windows']],
  ] as const;

  it.each(CASES)('%s: the buttons, the language and the name show what the form holds', async (language, systems) => {
    await open(<ScriptEditPage />, () => stashScriptDraft(draft(language)));
    expect(page!.mismatches).toEqual([]);
    expect(page!.onRecoverableError).not.toHaveBeenCalled();
    expect(shown()).toEqual([...systems]);
    expect(screen.getByLabelText(/^Language/)).toHaveValue(language);
    expect(screen.getByLabelText(/^Script name/)).toHaveValue('Clear print queue');
    // The assistant is the form's own reader: it gets the values that are saved.
    expect(panels).toHaveLength(1);
    const held = panels[0] as { osTypes: string[]; language: string; name: string };
    expect([...held.osTypes].sort()).toEqual([...systems]);
    expect(held).toMatchObject({ language, name: 'Clear print queue' });
  });

  it('bash: pressing Windows, which is off, adds it and shows it', async () => {
    await open(<ScriptEditPage />, () => stashScriptDraft(draft('bash')));
    fireEvent.click(systemButton('Windows'));
    expect(shown()).toEqual(['linux', 'macos', 'windows']);
    fireEvent.click(systemButton('Windows'));
    expect(shown()).toEqual(['linux', 'macos']);
  });

  it.each([['once', (ui: ReactElement) => ui], ['twice', (ui: ReactElement) => <StrictMode>{ui}</StrictMode>]])(
    'a first render that React calls %s takes the draft once and hands its text over once', async (_name, wrap) => {
      await open(wrap(<ScriptEditPage />), () => stashScriptDraft(draft('bash')));
      expect(shown()).toEqual(['linux', 'macos']);
      expect(sessionStorage.getItem(KEY)).toBeNull();
      expect(useScriptAiStore.getState().panelOpen).toBe(true);
      expect(handedOver).toEqual(['Write a Bash script for this fix: Clear queue']);
    });

  it('opening the page again does not bring the draft back', async () => {
    await open(<ScriptEditPage />, () => stashScriptDraft(draft('bash')));
    page!.unmount();
    useScriptAiStore.setState({ panelOpen: false, draftInput: null });
    handedOver = [];
    await open(<ScriptEditPage />);
    expect(shown()).toEqual(['windows']);
    expect(screen.getByLabelText(/^Script name/)).toHaveValue('');
    expect(handedOver).toEqual([]);
    expect(useScriptAiStore.getState().panelOpen).toBe(false);
  });
});

describe('a new script without a draft', () => {
  it('keeps the form the server drew, with its defaults', async () => {
    await open(<ScriptEditPage />);
    expect(page!.mismatches).toEqual([]);
    // A form asks for its editor once: it was not drawn a second time.
    expect(loadEditor).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(['windows']);
    expect(screen.getByLabelText(/^Language/)).toHaveValue('powershell');
    expect(document.activeElement).toBe(document.body);
    expect(useScriptAiStore.getState().panelOpen).toBe(false);
  });

  // The server does not know the user, so the form started for one who may write for all organizations.
  it.each([[false, 'org'], [true, 'partner']])('a user with canManagePartnerWide %s starts at "%s"', async (canManagePartnerWide, availability) => {
    scope.current = { scope: 'partner', partnerId: 'p-1' };
    useOrgStore.setState({ organizations: [{ id: 'o-1', name: 'One' }, { id: 'o-2', name: 'Two' }] as never });
    useAuthStore.setState({ user: { id: 'u1', permissions: [], canManagePartnerWide } } as never);
    await open(<ScriptEditPage />);
    const chosen = page!.container.querySelector<HTMLInputElement>('input[type="radio"]:checked');
    expect(chosen!.value).toBe(availability);
    expect(chosen).toBeEnabled();
  });
});
