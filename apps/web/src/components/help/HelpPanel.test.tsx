import { cleanup, render, screen, act } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHelpStore } from '@/stores/helpStore';
import HelpPanel from './HelpPanel';
import { i18n, loadLocale } from '@/lib/i18n';
import { isDocsEmbeddableOrigin } from '@/lib/docsEmbed';

vi.mock('@/lib/docsEmbed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/docsEmbed')>()),
  isDocsEmbeddableOrigin: vi.fn(() => true),
}));

// Mock the aiStore lazy import inside helpStore
vi.mock('@/stores/aiStore', () => ({
  useAiStore: Object.assign(vi.fn(), { getState: () => ({ close: vi.fn() }) }),
}));

// Stub open to suppress navigation side-effects
vi.stubGlobal('open', vi.fn());

beforeEach(() => {
  useHelpStore.setState({ isOpen: false });
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

describe('HelpPanel keyboard shortcut', () => {
  it('localizes the generic documentation label in pt-BR', async () => {
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');
    useHelpStore.setState({ isOpen: true, label: 'Documentation' });

    render(<HelpPanel />);

    expect(screen.getByText('Documentação')).toBeInTheDocument();
  });
  it.each([['MacIntel', 'Cmd'], ['Win32', 'Ctrl']])('on %s its close button names %s', (platform, modifier) => {
    const system = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
    useHelpStore.setState({ isOpen: true });
    render(<HelpPanel />);
    expect(screen.getByRole('button', { name: `Close (${modifier}+Shift+H)` })).toHaveAttribute('title', `Close (${modifier}+Shift+H)`);
    system.mockRestore();
  });

  it('Cmd+Shift+H (uppercase H) toggles the panel open', () => {
    render(<HelpPanel />);
    expect(useHelpStore.getState().isOpen).toBe(false);

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'H', metaKey: true, shiftKey: true, bubbles: true })
    );

    expect(useHelpStore.getState().isOpen).toBe(true);
  });

  it('Ctrl+Shift+h (lowercase) also toggles', () => {
    render(<HelpPanel />);
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'h', ctrlKey: true, shiftKey: true, bubbles: true })
    );
    expect(useHelpStore.getState().isOpen).toBe(true);
  });

  it('Cmd+Shift+H while open closes the panel', () => {
    useHelpStore.setState({ isOpen: true });
    render(<HelpPanel />);

    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'H', metaKey: true, shiftKey: true, bubbles: true })
    );

    expect(useHelpStore.getState().isOpen).toBe(false);
  });

  it('does not trigger without shift', () => {
    render(<HelpPanel />);
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'h', metaKey: true, bubbles: true })
    );
    expect(useHelpStore.getState().isOpen).toBe(false);
  });
});

describe('HelpPanel hydration', () => {
  it('hydrates cleanly on a non-embeddable origin, then shows the embed-blocked message', async () => {
    vi.mocked(isDocsEmbeddableOrigin).mockReturnValue(true);
    const serverHtml = renderToString(<HelpPanel />);
    const container = document.createElement('div');
    container.innerHTML = serverHtml;
    document.body.appendChild(container);

    vi.mocked(isDocsEmbeddableOrigin).mockReturnValue(false);
    const onRecoverableError = vi.fn();
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(container, <HelpPanel />, { onRecoverableError });
    });

    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toContain(i18n.t('longTail.help.HelpPanel.embedBlocked', { ns: 'common' }));
    await act(async () => { root.unmount(); });
    container.remove();
    vi.mocked(isDocsEmbeddableOrigin).mockReturnValue(true);
  });
});
