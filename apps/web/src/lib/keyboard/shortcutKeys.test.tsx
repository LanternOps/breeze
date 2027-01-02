import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useShortcutKeys } from './shortcutKeys';

const Name = () => <p>{useShortcutKeys()('Shift+A')}</p>;
const on = (platform: string) => vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);

describe('useShortcutKeys', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([['MacIntel', 'Cmd+Shift+A'], ['Win32', 'Ctrl+Shift+A'], ['Linux x86_64', 'Ctrl+Shift+A']])('on %s it says %s', (platform, text) => {
    on(platform);
    render(<Name />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('agrees with the server on a Mac at the first render, and names Cmd after it', async () => {
    on('MacIntel');
    const host = document.createElement('div');
    host.innerHTML = renderToString(<Name />);
    expect(host).toHaveTextContent('Ctrl+Shift+A');
    const mismatch = vi.fn();
    await act(async () => { hydrateRoot(host, <Name />, { onRecoverableError: mismatch }); });
    expect(mismatch).not.toHaveBeenCalled();
    expect(host).toHaveTextContent('Cmd+Shift+A');
  });
});

describe('texts that name one shortcut', () => {
  const locales = resolve(process.cwd(), 'src/locales');
  const KEYS: Array<[string, string]> = [
    ['common', 'layout.header.aiTitle'],
    ['common', 'layout.header.helpTitle'],
    ['common', 'longTail.help.HelpPanel.closeShortcut'],
    ['common', 'longTail.onboarding.OnboardingTour.steps.search.description'],
    ['common', 'longTail.onboarding.OnboardingTour.steps.aiHelp.description'],
    ['ai', 'aiChatSidebar.closeShortcut'],
    ['ai', 'workspaceTabBar.newTabShortcut'],
  ];
  it.each(readdirSync(locales, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name))('%s takes the keys as a value', (locale) => {
    for (const [file, key] of KEYS) {
      const text = key.split('.').reduce<any>((at, part) => at[part], JSON.parse(readFileSync(resolve(locales, locale, `${file}.json`), 'utf8')));
      expect(text, `${file} ${key}`).toContain('{{keys}}');
      expect(text, `${file} ${key}`).not.toMatch(/Cmd|Ctrl|Befehl|[⌘⇧]/);
    }
  });
});
