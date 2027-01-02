import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { StrictMode, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { hydrateFromServer } from '@/__tests__/hydrateFromServer';
import { confirmLeave } from '@/lib/unsavedWork';
import { stashScriptDraft, type ScriptDraftHandoff } from '@/lib/scriptDraftHandoff';

// /scripts/new after a page load, with the real form: the server draws it
// without the draft, which only the browser has. React keeps the server's class
// when the first browser render asks for another, so the buttons of the systems
// showed the form without the draft while the form held the draft.

const { fetchWithAuthMock, loadEditor, panels } = vi.hoisted(() => ({
  loadEditor: vi.fn(),
  fetchWithAuthMock: vi.fn(),
  panels: [] as unknown[],
}));
vi.mock('@monaco-editor/react', () => ({
  __esModule: true,
  default: ({ value, onChange }: { value?: string; onChange?: (next: string) => void }) => (
    <textarea data-testid="editor" value={value ?? ''} onChange={(e) => onChange?.(e.target.value)} />
  ),
  loader: { config: vi.fn() },
}));
vi.mock('@/lib/monacoLoader', () => ({ configureMonacoLoader: loadEditor }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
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
const { setDraftInput } = useScriptAiStore.getState();

const open = async (ui: ReactElement, inBrowser?: () => void) => { page = await hydrateFromServer(ui, 1440, inBrowser); };
/** The assistant and Save are for a person who may write scripts. Only the browser knows the user. */
const WRITE = [{ resource: 'scripts', action: 'write' }];
const signIn = (more: object = {}) => useAuthStore.setState({ user: { id: 'u1', permissions: WRITE, ...more } } as never);
const SYSTEMS = { Windows: 'windows', macOS: 'macos', Linux: 'linux' } as const;
const systemButton = (name: string) => screen.getByRole('button', { name });
/** The systems whose button is drawn as chosen. */
const shown = () => Object.entries(SYSTEMS).filter(([name]) => systemButton(name).classList.contains('bg-primary')).map(([, os]) => os).sort();

beforeEach(() => {
  loadEditor.mockReset();
  loadEditor.mockResolvedValue(undefined);
  panels.length = 0;
  handedOver = [];
  fetchWithAuthMock.mockImplementation(async (_url: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === 'POST' ? { id: 's-new' } : { data: [], pagination: { total: 0 } })));
  sessionStorage.clear();
  useScriptAiStore.setState({
    panelOpen: false, draftInput: null,
    setDraftInput: (text) => { handedOver.push(text); setDraftInput(text); },
  });
});
afterEach(() => {
  useScriptAiStore.setState({ setDraftInput });
  page?.unmount();
  page = undefined;
  window.matchMedia = originalMatchMedia;
  useAuthStore.setState({ user: null, tokens: null });
  useOrgStore.setState({ organizations: [], currentOrgId: null });
});

describe('a new script opened from a draft', () => {
  const CASES = [
    ['bash', ['linux', 'macos']],
    ['python', ['linux', 'macos', 'windows']],
    ['powershell', ['windows']],
    ['cmd', ['windows']],
  ] as const;

  it.each(CASES)('%s: the buttons, the language and the name show what the form holds', async (language, systems) => {
    await open(<ScriptEditPage />, () => { signIn(); stashScriptDraft(draft(language)); });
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

  // React may drop a first render before it is committed and start over. A draft
  // read during the dropped one was gone for the next: the form opened empty.
  it('a first render that React drops and repeats does not lose the draft', async () => {
    let wait: Promise<void> | null = null;
    let ready = true;
    function Unready() {
      if (!ready) throw (wait ??= Promise.resolve().then(() => { ready = true; }));
      return null;
    }
    await open(<><ScriptEditPage /><Unready /></>, () => { ready = false; stashScriptDraft(draft('bash')); });
    expect(wait).not.toBeNull();
    expect(shown()).toEqual(['linux', 'macos']);
    expect(screen.getByLabelText(/^Script name/)).toHaveValue('Clear print queue');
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

  // As a page load brings them: the user is stored in the browser, while the
  // token and the organizations are read afterwards. The server knew none.
  describe.each([1, 2])('with %i organizations in reach', (count) => {
    const claims = btoa(JSON.stringify({ scope: 'partner', partnerId: 'p-1', orgId: null }));
    const load = async (canManagePartnerWide: boolean) => {
      await open(<ScriptEditPage />, () => {
        signIn({ canManagePartnerWide });
      });
      act(() => {
        useAuthStore.setState({ tokens: { accessToken: `x.${claims}.x`, expiresInSeconds: 3600 } } as never);
        useOrgStore.setState({ currentOrgId: 'o-1', organizations: [{ id: 'o-1', name: 'One' }, { id: 'o-2', name: 'Two' }].slice(0, count) as never });
      });
    };

    it.each([[false, 'org'], [true, 'partner']])('canManagePartnerWide %s: the form starts at and saves "%s"', async (canManagePartnerWide, availability) => {
      await load(canManagePartnerWide);
      const chosen = page!.container.querySelector<HTMLInputElement>('input[type="radio"]:checked');
      if (count > 1) {
        expect(chosen!.value).toBe(availability);
        expect(chosen).toBeEnabled();
      } else {
        expect(chosen).toBeNull();
      }
      // The person has changed nothing yet: leaving asks nothing.
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
      confirmLeave();
      expect(ask).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText(/^Script name/), { target: { value: 'Mine' } });
      fireEvent.change(await screen.findByTestId('editor'), { target: { value: 'echo 1' } });
      await act(async () => { fireEvent.submit(page!.container.querySelector('form')!); });
      const post = await waitFor(() => {
        const call = fetchWithAuthMock.mock.calls.find(([url, init]) => url === '/scripts' && init?.method === 'POST');
        expect(call).toBeDefined();
        return JSON.parse(call![1].body);
      });
      expect(post).toMatchObject({ name: 'Mine', availability, ...(availability === 'org' ? { orgId: 'o-1' } : {}) });
    });
  });
});
