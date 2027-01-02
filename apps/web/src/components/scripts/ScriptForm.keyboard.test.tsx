import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// A stand-in for Monaco with the parts that count here: it takes the focus, and it has a name.
const editor = vi.hoisted(() => ({ loads: true }));
vi.mock('@monaco-editor/react', async () => {
  const React = (await vi.importActual<typeof import('react')>('react'));
  function MockEditor({ onMount, value, onChange, options }: {
    onMount?: (e: unknown) => void; value?: string; onChange?: (v: string) => void; options?: { ariaLabel?: string };
  }) {
    const ref = React.useRef<HTMLTextAreaElement>(null);
    React.useEffect(() => {
      onMount?.({ layout: vi.fn(), dispose: vi.fn(), focus: () => ref.current?.focus() });
    }, []);
    return React.createElement('textarea', {
      ref, 'data-testid': 'mock-monaco', 'aria-label': options?.ariaLabel, value,
      onChange: (e: { target: { value: string } }) => onChange?.(e.target.value),
    });
  }
  return { __esModule: true, default: MockEditor, loader: { config: vi.fn() } };
});

vi.mock('@/lib/monacoLoader', () => ({
  configureMonacoLoader: async () => { if (!editor.loads) throw new Error('no editor'); },
}));

vi.mock('./ScriptAiPanel', async () => {
  const { useScriptAiStore } = await import('@/stores/scriptAiStore');
  return { default: () => <button type="button" onClick={() => useScriptAiStore.getState().closePanel()}>In the panel</button> };
});

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
vi.mock('@/stores/auth', async () => {
  const actual = await vi.importActual<typeof import('@/stores/auth')>('@/stores/auth');
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

import ScriptForm from './ScriptForm';
import { useScriptAiStore } from '@/stores/scriptAiStore';
import { useAuthStore } from '@/stores/auth';

const values = { name: 'Draft', category: 'Custom', language: 'bash' as const, osTypes: ['linux' as const], content: 'exit 0' };
const CONTENT_ERROR = 'Script content is required';
const save = () => screen.getByRole('button', { name: /save script|saving/i });
const alertWith = (text: string) => screen.queryAllByRole('alert').filter((region) => region.textContent?.includes(text));

// jsdom lets focus() land inside `inert`; a browser does not.
const nativeFocus = HTMLElement.prototype.focus;
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    if (!this.closest('[inert]')) nativeFocus.call(this, options);
  });
  editor.loads = true;
  useAuthStore.setState({ user: { id: 'u-1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useScriptAiStore.setState({ panelOpen: false });
  fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('ScriptForm: a save that cannot go through says so', () => {
  it('without a text: the editor takes the focus, and the reason is read out from a region that was there before', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ScriptForm onSubmit={onSubmit} defaultValues={{ ...values, content: '' }} />);
    const field = await screen.findByTestId('mock-monaco');
    const regions = screen.getAllByRole('alert');
    save().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(field).toHaveFocus());
    expect(onSubmit).not.toHaveBeenCalled();
    const [region] = alertWith(CONTENT_ERROR);
    expect(regions).toContain(region);

    // Once more: the text is a new one for a screen reader, else it would stay silent.
    const said = screen.getByText(CONTENT_ERROR);
    save().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(field).toHaveFocus());
    await waitFor(() => expect(screen.getByText(CONTENT_ERROR)).not.toBe(said));
    expect(alertWith(CONTENT_ERROR)).toHaveLength(1);
  });

  it('without a text while the editor has not loaded: the focus goes to its place, not to nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    editor.loads = false;
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, content: '' }} />);
    save().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('group', { name: 'Script Content' })).toHaveFocus());
  });

  it('the first field on the page wins, and its error is its description', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, name: '', content: '' }} />);
    await screen.findByTestId('mock-monaco');
    save().focus();
    await user.keyboard('{Enter}');
    const name = screen.getByLabelText('Script name');
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription('Script name is required');
  });

  it('only the error of the field that gets the focus is read out, not the one of the editor after it', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, name: '', content: '' }} />);
    await screen.findByTestId('mock-monaco');
    save().focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText(CONTENT_ERROR)).toBeInTheDocument();
    expect(alertWith(CONTENT_ERROR)).toHaveLength(0);
  });

  it('Enter in the wrong field itself: no focus moves, so a region reads the error, each time', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, name: '' }} />);
    const regions = screen.getAllByRole('alert');
    screen.getByLabelText('Script name').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(alertWith('Script name is required')).toHaveLength(1));
    const [region] = alertWith('Script name is required');
    expect(regions).toContain(region);
    const said = region!.firstElementChild;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(region!.firstElementChild).not.toBe(said));
    await user.keyboard('A name');
    await waitFor(() => expect(region).toBeEmptyDOMElement());
  });

  it('a later error does not take the focus from the editor', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, content: '', timeoutSeconds: 9999 }} />);
    const field = await screen.findByTestId('mock-monaco');
    save().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(field).toHaveFocus());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(field).toHaveFocus();
  });

  it('in a closed section: it opens, and the field has the focus, a name and its error', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, parameters: [{ name: 'ok', type: 'string' }, { name: '1 bad', type: 'string' }] }} />);
    const section = screen.getByRole('button', { name: /^parameters/i });
    await user.click(section);
    save().focus();
    await user.keyboard('{Enter}');
    const row = await screen.findByRole('group', { name: 'Parameter 2' });
    const field = within(row).getByLabelText('Name');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(/Parameter names must start/);
  });

  it('an error that had no text on the page has one: too many secret parameters', async () => {
    const user = userEvent.setup();
    const parameters = Array.from({ length: 33 }, (_, i) => ({ name: `s${i}`, source: 'tenantSecret' as const, variableKey: `k${i}` }));
    render(<ScriptForm defaultValues={{ ...values, parameters }} />);
    save().focus();
    await user.keyboard('{Enter}');
    const source = screen.getByLabelText('Source for parameter 33');
    await waitFor(() => expect(source).toHaveFocus());
    expect(source).toHaveAccessibleDescription('A script cannot declare more than 32 secret parameters');
  });
});

describe('ScriptForm: Save keeps the focus', () => {
  it('while it saves, and after; neither a second press nor Enter in a field sends it again', async () => {
    const user = userEvent.setup();
    let settle = () => {};
    const onSubmit = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    const onCancel = vi.fn();
    render(<ScriptForm onSubmit={onSubmit} onCancel={onCancel} defaultValues={values} />);
    save().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(save()).toHaveFocus();
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    await user.type(screen.getByLabelText('Script name'), '{Enter}');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    save().focus();
    await act(async () => settle());
    await waitFor(() => expect(save()).not.toHaveAttribute('aria-disabled', 'true'));
    expect(save()).toHaveFocus();
  });

  it('keys that are held down save once', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ScriptForm onSubmit={onSubmit} defaultValues={values} />);
    const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    save().focus();
    await user.keyboard('{Enter>}');
    await settled();
    // user-event lifts the key between two calls, so the repeats of a browser are sent here. Prevented: the key presses nothing.
    for (const field of [save(), screen.getByLabelText('Script name')]) {
      expect(fireEvent.keyDown(field, { key: 'Enter', code: 'Enter', repeat: true })).toBe(false);
      expect(fireEvent.keyDown(field, { key: 'Enter', code: 'Enter' })).toBe(true);
    }
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true, repeat: true });
    await settled();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('the reason of a refused save comes into a region that was there before', () => {
    const { rerender } = render(<ScriptForm defaultValues={values} />);
    const before = screen.getAllByRole('alert');
    rerender(<ScriptForm defaultValues={values} saveError="A secret cannot be used here" />);
    expect(before).toContain(alertWith('A secret cannot be used here')[0]);
  });
});

describe('ScriptForm: the key for the assistant', () => {
  const press = (init: KeyboardEventInit, target: Element | Window = window) => {
    const event = createEvent.keyDown(target as Element, { ctrlKey: true, shiftKey: true, ...init });
    fireEvent(target as Element, event);
    return event;
  };
  const open = () => useScriptAiStore.getState().panelOpen;

  it.each([
    ['Shift gives the capital letter (Windows and Linux)', { key: 'I', code: 'KeyI' }],
    ['a Mac gives the small one', { key: 'i', code: 'KeyI', ctrlKey: false, metaKey: true }],
    ['a keyboard without Latin letters', { key: 'Ш', code: 'KeyI' }],
  ])('%s', (_name, init) => {
    render(<ScriptForm defaultValues={values} />);
    expect(press(init).defaultPrevented).toBe(true);
    expect(open()).toBe(true);
  });

  it.each([
    ['AltGr, which types a character', { key: 'I', code: 'KeyI', altKey: true }],
    ['a text that is being composed', { key: 'I', code: 'KeyI', isComposing: true }],
    ['a key that is held down', { key: 'I', code: 'KeyI', repeat: true }],
    ['another letter in the place of I', { key: 'C', code: 'KeyI' }],
  ])('not for %s', (_name, init) => {
    render(<ScriptForm defaultValues={values} />);
    press(init);
    expect(open()).toBe(false);
  });

  it('not while a dialog is open over the form, and not when the editor used the key itself', () => {
    const { rerender } = render(<><ScriptForm defaultValues={values} /><div role="dialog" aria-modal="true"><input aria-label="In the dialog" /></div></>);
    press({ key: 'I', code: 'KeyI' }, screen.getByLabelText('In the dialog'));
    expect(open()).toBe(false);
    rerender(<><ScriptForm defaultValues={values} /><input aria-label="Uses it" onKeyDown={(e) => e.preventDefault()} /></>);
    press({ key: 'I', code: 'KeyI' }, screen.getByLabelText('Uses it'));
    expect(open()).toBe(false);
  });

  it('closing the panel from inside it gives the focus to its button', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={values} />);
    const toggle = screen.getByRole('button', { name: 'Breeze AI' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    screen.getByRole('button', { name: 'In the panel' }).focus();
    await user.keyboard('{Control>}{Shift>}I{/Shift}{/Control}');
    expect(screen.queryByRole('button', { name: 'In the panel' })).toBeNull();
    expect(toggle).toHaveFocus();
  });
});

describe('ScriptForm: names and hints', () => {
  it.each([['Win32', 'Ctrl+Shift+I', 'Ctrl+M'], ['MacIntel', '⌘⇧I', 'Ctrl+Shift+M']])('%s: names its own keys', async (platform, assistant, leave) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    render(<ScriptForm defaultValues={values} />);
    expect(screen.getByTitle(`Toggle Breeze AI (${assistant})`)).toBeInTheDocument();
    const hint = `Tab indents in the editor. Press ${leave} to let Tab move on from it, and again to indent.`;
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(await screen.findByTestId('mock-monaco')).toHaveAccessibleName(`Script Content. ${hint}`);
  });

  it('the systems say which are chosen, and a button that removes says what', () => {
    render(<ScriptForm defaultValues={{
      ...values, parameters: [{ name: 'days', type: 'string' }, { name: '', type: 'string' }],
      exitCodeSeverityMapping: [{ exitCode: '7', severity: 'high' }],
    }} />);
    const systems = within(screen.getByRole('group', { name: 'Target OS' }));
    expect(systems.getByRole('button', { name: 'Linux' })).toHaveAttribute('aria-pressed', 'true');
    expect(systems.getByRole('button', { name: 'Windows' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Remove parameter: days' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove parameter: 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove mapping: exit code 7' })).toBeInTheDocument();
  });
});

describe('ScriptForm: the focus after a row is removed', () => {
  const row = (name: string) => ({ name, type: 'string' as const, defaultValue: '', required: false, source: 'runtime' as const });
  const KINDS = [
    ['a parameter', { parameters: [row('one'), row('two'), row('three')] },
      (name: string) => `Remove parameter: ${name}`, ['one', 'two', 'three'], 'Add parameter'],
    ['an exit code', { exitCodeSeverityMapping: ['1', '2', '3'].map((exitCode) => ({ exitCode, severity: 'high' as const })) },
      (code: string) => `Remove mapping: exit code ${code}`, ['1', '2', '3'], 'Add exit code'],
  ] as const;

  it.each(KINDS)('%s: the next row, the one before after the last, and then the button that adds one', async (_what, held, named, [first, second, third], add) => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, ...held } as never} />);
    await screen.findByTestId('mock-monaco');
    const button = (name: string) => screen.getByRole('button', { name: named(name) });
    const remove = async (name: string) => { button(name).focus(); await user.keyboard('{Enter}'); };
    await remove(second);
    await waitFor(() => expect(button(third)).toHaveFocus());
    await remove(third);
    await waitFor(() => expect(button(first)).toHaveFocus());
    await remove(first);
    await waitFor(() => expect(screen.getByRole('button', { name: add })).toHaveFocus());
    // From there the keys go on: a new row, and its removal.
    await user.keyboard('{Enter}');
    expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(1);
  });

  it('saving from a field of a row does not move the focus to the button that removes the row', async () => {
    const user = userEvent.setup();
    render(<ScriptForm onSubmit={async () => {}} defaultValues={{ ...values, ...KINDS[0][1] } as never} />);
    await screen.findByTestId('mock-monaco');
    const name = () => screen.getByDisplayValue('two');
    name().focus();
    await user.keyboard('{Control>}s{/Control}');
    await act(() => new Promise((resolve) => { setTimeout(resolve, 200); }));
    expect(name()).toHaveFocus();
  });

  it('a press with the mouse moves it too, and a field that was focused meanwhile keeps it', async () => {
    const user = userEvent.setup();
    render(<ScriptForm defaultValues={{ ...values, ...KINDS[0][1] } as never} />);
    await screen.findByTestId('mock-monaco');
    await user.click(screen.getByRole('button', { name: 'Remove parameter: one' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove parameter: two' })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Remove parameter: two' }));
    screen.getByLabelText('Script name').focus();
    await act(() => new Promise((resolve) => { setTimeout(resolve, 150); }));
    expect(screen.getByLabelText('Script name')).toHaveFocus();
  });

  it.each(KINDS)('%s: a key that is held down removes one row, not the next ones too', async (_what, held, named, [first], add) => {
    render(<ScriptForm defaultValues={{ ...values, ...held } as never} />);
    await screen.findByTestId('mock-monaco');
    // Prevented: the key presses nothing.
    const repeats = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Enter', code: 'Enter', repeat: true });
    expect(repeats(screen.getByRole('button', { name: named(first) }))).toBe(false);
    for (const button of screen.getAllByRole('button', { name: /^Remove (parameter|mapping)/ })) fireEvent.click(button);
    expect(repeats(screen.getByRole('button', { name: add }))).toBe(false);
  });

  it('a variable that is picked from its menu leaves the focus at the menu, not at the removal', async () => {
    const user = userEvent.setup();
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'v1', key: 'region', value: 'x', description: null, isSecret: false }] }), { status: 200 }));
    const bound = { name: 'where', type: 'string', required: false, source: 'tenantVariable', variableKey: '' };
    render(<ScriptForm defaultValues={{ ...values, parameters: [bound] } as never} />);
    await screen.findByTestId('mock-monaco');
    const menu = screen.getByTitle('Choose a variable');
    await user.click(menu);
    await user.click(await screen.findByRole('menuitem', { name: /region/ }));
    await act(() => new Promise((resolve) => { setTimeout(resolve, 150); }));
    expect(screen.getByDisplayValue('region')).toBeInTheDocument();
    expect(menu).toHaveFocus();
  });

  it('the menu of variables gives the focus back by itself: the form does not do it a second time', async () => {
    fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'v1', key: 'region', value: 'x', description: null, isSecret: false }] }), { status: 200 }));
    const bound = { name: 'where', type: 'string', required: false, source: 'tenantVariable', variableKey: '' };
    render(<ScriptForm defaultValues={{ ...values, parameters: [bound] } as never} />);
    await screen.findByTestId('mock-monaco');
    const menu = screen.getByTitle('Choose a variable');
    fireEvent.click(menu);
    const row = await screen.findByRole('menuitem', { name: /region/ });
    const focus = vi.fn();
    menu.focus = focus;
    fireEvent.click(row);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
