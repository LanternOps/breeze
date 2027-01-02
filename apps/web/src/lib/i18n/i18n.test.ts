import { createElement, startTransition, useEffect } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { act } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyLocale,
  i18n,
  loadLocale,
  scheduleStoredLocaleAfterHydration,
  setLocale,
  syncDocumentLocaleMetadata,
} from './index';
import { addTexts, englishTexts } from './loadedTexts';
import { LOCALE_STORAGE_KEY, type LocalePreference } from '../appearance';
import { setPageItemPrefix } from '../pageItemName';

/** What the Astro layout renders for a page with `titleKey` (see Layout.astro). */
function setTitleKey(key: string, serverTitle: string): void {
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="breeze-title-key"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'breeze-title-key';
    document.head.appendChild(meta);
  }
  meta.content = key;
  document.title = serverTitle;
}

describe('i18n runtime (namespaced, lazy locales)', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await i18n.changeLanguage('en');
  });

  it('initializes synchronously with English', () => {
    expect(i18n.isInitialized).toBe(true);
    expect(i18n.t('nav.dashboard')).toBe('Dashboard');
  });

  it('auto-registers every en namespace file', () => {
    expect(i18n.hasResourceBundle('en', 'common')).toBe(true);
    expect(i18n.hasResourceBundle('en', 'settings')).toBe(true);
  });

  it('memoizes concurrent loads for the same locale', async () => {
    const first = loadLocale('pt-BR');
    const second = loadLocale('pt-BR');

    expect(second).toBe(first);
    await first;
  });

  it('defers the stored locale until Astro finishes initial hydration', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    let scheduledTask: (() => void) | undefined;

    scheduleStoredLocaleAfterHydration(task => {
      scheduledTask = task;
    });

    expect(i18n.language).toBe('en');
    expect(scheduledTask).toBeTypeOf('function');

    scheduledTask?.();

    await vi.waitFor(() => expect(i18n.language).toBe('pt-BR'));
    expect(i18n.t('nav.dashboard')).toBe('Painel');
  });

  it('lazy-loads pt-BR and translates after setLocale', async () => {
    setLocale('pt-BR');
    await loadLocale('pt-BR');
    await vi.waitFor(() => expect(i18n.language).toBe('pt-BR'));
    expect(i18n.t('nav.dashboard')).toBe('Painel');
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('pt-BR');
  });

  it('resolves cross-namespace keys with explicit ns prefix', async () => {
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');
    expect(i18n.t('settings:language.title')).toBe('Idioma');
  });

  it('synchronizes the document language and localized page title', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    setTitleKey('titles.dashboard', 'Dashboard | Breeze RMM');
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');

    // The languageChanged listener updates the currently loaded page.
    expect(document.documentElement.lang).toBe('pt-BR');
    expect(document.title).toBe('Painel | Breeze RMM');

    // Astro page-load uses the same synchronizer after client navigation.
    setTitleKey('titles.settingsProfile', 'Profile Settings | Breeze RMM');
    syncDocumentLocaleMetadata(document);
    expect(document.title).toBe('Configurações de perfil | Breeze RMM');

    setTitleKey('titles.vulnerabilities', 'Vulnerabilities | Breeze RMM');
    syncDocumentLocaleMetadata(document);
    expect(document.title).toBe('Vulnerabilidades | Breeze RMM');
  });

  // #12619: the server renders the title in the locale it was told (cookie or
  // Accept-Language). When that is not the reader's language, the client must
  // correct it for every page with a titleKey, not a hand-kept list of paths.
  it('translates the title of any page that declares a titleKey (#12619)', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');

    setTitleKey('titles.flows', 'Flows | Breeze RMM');
    syncDocumentLocaleMetadata(document);
    expect(document.title).toBe('Abläufe | Breeze RMM');

    setTitleKey('titles.jobs', 'Jobs | Breeze RMM');
    syncDocumentLocaleMetadata(document);
    expect(document.title).toBe('Aufträge | Breeze RMM');
  });

  it('keeps the item name a detail page put in front of the title', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await loadLocale('de-DE');
    setTitleKey('titles.jobsDetail', 'Edit Job | Breeze RMM');
    setPageItemPrefix('Daily cleanup · ');
    document.title = 'Daily cleanup · Edit Job | Breeze RMM';
    try {
      await i18n.changeLanguage('de-DE');
      expect(document.title).toBe('Daily cleanup · Auftrag bearbeiten | Breeze RMM');
    } finally {
      setPageItemPrefix(null);
    }
  });

  it('does not turn a localized server title English while the stored locale is still loading', () => {
    // Full page load: the server rendered German from the cookie, i18next
    // still starts in English until the stored locale applies after hydration.
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    setTitleKey('titles.flows', 'Abläufe | Breeze RMM');
    expect(i18n.language).toBe('en');

    syncDocumentLocaleMetadata(document);

    expect(document.title).toBe('Abläufe | Breeze RMM');
  });

  it('leaves the title alone on a page without a titleKey', async () => {
    document.head.querySelector('meta[name="breeze-title-key"]')?.remove();
    document.title = 'Custom | Breeze RMM';
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(document.title).toBe('Custom | Breeze RMM');
  });

  it('keeps the last locale request when an earlier loader resolves later', async () => {
    let resolvePortuguese!: () => void;
    const portugueseLoad = new Promise<void>(resolve => {
      resolvePortuguese = resolve;
    });
    const changeLanguage = vi.fn(async () => undefined);
    const dependencies = {
      loadLocale: vi.fn((locale: LocalePreference) =>
        locale === 'pt-BR' ? portugueseLoad : Promise.resolve()
      ),
      changeLanguage,
    };

    const earlier = applyLocale('pt-BR', dependencies);
    const latest = applyLocale('en', dependencies);
    await expect(latest).resolves.toEqual({ locale: 'en', usedFallback: false });
    resolvePortuguese();
    // The superseded request's own load never throws, so it reports its own
    // outcome as a non-fallback success even though the newer 'en' request
    // is the one that actually won the race (see the JSDoc on applyLocale).
    await expect(earlier).resolves.toEqual({ locale: 'pt-BR', usedFallback: false });

    expect(changeLanguage).toHaveBeenCalledTimes(1);
    expect(changeLanguage).toHaveBeenCalledWith('en');
  });

  it('ignores a stale loader rejection without an English rollback', async () => {
    let rejectPortuguese!: (error: Error) => void;
    const portugueseLoad = new Promise<void>((_resolve, reject) => {
      rejectPortuguese = reject;
    });
    const changeLanguage = vi.fn(async () => undefined);
    const dependencies = {
      loadLocale: vi.fn((locale: LocalePreference) =>
        locale === 'pt-BR' ? portugueseLoad : Promise.resolve()
      ),
      changeLanguage,
    };

    const earlier = applyLocale('pt-BR', dependencies);
    const latest = applyLocale('en', dependencies);
    await expect(latest).resolves.toEqual({ locale: 'en', usedFallback: false });
    rejectPortuguese(new Error('chunk unavailable'));
    // Superseded before its own failure landed: the earlier request defers
    // to the newer one entirely and does not dispatch its own fallback.
    await expect(earlier).resolves.toEqual({ locale: 'pt-BR', usedFallback: false });

    expect(changeLanguage).toHaveBeenCalledTimes(1);
    expect(changeLanguage).toHaveBeenCalledWith('en');
  });

  it('falls back to English when the latest locale loader rejects, and reports the wrapped error', async () => {
    const changeLanguage = vi.fn(async () => undefined);
    const reportError = vi.fn();
    const dependencies = {
      loadLocale: vi.fn((locale: LocalePreference) =>
        locale === 'pt-BR'
          ? Promise.reject(new Error('chunk unavailable'))
          : Promise.resolve()
      ),
      changeLanguage,
      reportError,
    };

    await expect(applyLocale('pt-BR', dependencies)).resolves.toEqual({
      locale: 'pt-BR',
      usedFallback: true,
    });

    expect(dependencies.loadLocale).toHaveBeenNthCalledWith(1, 'pt-BR');
    expect(dependencies.loadLocale).toHaveBeenNthCalledWith(2, 'en');
    expect(changeLanguage).toHaveBeenCalledOnce();
    expect(changeLanguage).toHaveBeenCalledWith('en');

    // FIX 1: the raw chunk-load error is wrapped in a distinct message before
    // reaching reportError, since Sentry's ignoreErrors filters the raw
    // "Failed to fetch dynamically imported module" message by text.
    expect(reportError).toHaveBeenCalledTimes(1);
    const [reportedError, reportedLocale] = reportError.mock.calls[0];
    expect(reportedError).toBeInstanceOf(Error);
    expect((reportedError as Error).message).toBe('i18n: failed to load locale "pt-BR"');
    expect((reportedError as Error).cause).toBeInstanceOf(Error);
    expect(reportedLocale).toBe('pt-BR');
  });

  it('reports both the original failure and the fallback failure when English also fails to load, without an unhandled rejection', async () => {
    const changeLanguage = vi.fn(async () => undefined);
    const reportError = vi.fn();
    const dependencies = {
      loadLocale: vi.fn((locale: LocalePreference) =>
        Promise.reject(new Error(`${locale} chunk unavailable`))
      ),
      changeLanguage,
      reportError,
    };

    await expect(applyLocale('pt-BR', dependencies)).resolves.toEqual({
      locale: 'pt-BR',
      usedFallback: true,
    });

    expect(changeLanguage).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(2);

    const [firstError, firstLocale] = reportError.mock.calls[0];
    expect((firstError as Error).message).toBe('i18n: failed to load locale "pt-BR"');
    expect(firstLocale).toBe('pt-BR');

    const [secondError, secondLocale] = reportError.mock.calls[1];
    expect((secondError as Error).message).toBe('i18n: fallback to English failed');
    expect((secondError as Error).cause).toBeInstanceOf(Error);
    expect(secondLocale).toBe('en');
  });

  it('reports a missing key handler invocation at most once per key per session', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const missingKey = `__i18nTelemetryMissingKeyTest_${Date.now()}_${Math.random()}`;

    i18n.t(missingKey);
    i18n.t(missingKey);
    i18n.t(missingKey);

    const matches = warnSpy.mock.calls.filter(call => String(call[0]).includes(missingKey));
    expect(matches).toHaveLength(1);
    expect(matches[0][0]).toBe(`[i18n] missing key: common:${missingKey}`);

    warnSpy.mockRestore();
  });

  describe('scheduleAfterAstroHydration (real implementation, not the injected stand-in)', () => {
    afterEach(() => {
      for (const island of document.querySelectorAll('astro-island')) {
        island.remove();
      }
    });

    it('runs the task immediately when there are no pending islands', async () => {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');

      scheduleStoredLocaleAfterHydration();

      await vi.waitFor(() => expect(i18n.language).toBe('pt-BR'));
    });

    it('defers the task until the last pending island finishes hydrating', async () => {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');

      const island = document.createElement('astro-island');
      island.setAttribute('ssr', '');
      island.setAttribute('client', 'load');
      document.body.appendChild(island);

      scheduleStoredLocaleAfterHydration();

      // Still pending: the task must not have run yet.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(i18n.language).toBe('en');

      // Astro removes the `ssr` marker once the island finishes hydrating.
      island.removeAttribute('ssr');

      await vi.waitFor(() => expect(i18n.language).toBe('pt-BR'));
    });

    // Astro clears `ssr` when hydration is DISPATCHED, not when React commits it. React works in
    // slices, and timers and idle callbacks run between them: a language that changes there meets
    // the English markup of the server in the middle of hydration.
    it('waits for the commit of an island that React hydrates in many slices', async () => {
      await loadLocale('pt-BR');
      window.localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
      const languageAtCommit: string[] = [];
      const mismatches: unknown[] = [];
      function Slow({ index }: { index: number }) {
        const { t } = useTranslation('common');
        if (slow) { const until = performance.now() + 8; while (performance.now() < until) { /* one slice */ } }
        useEffect(() => { if (index === 0) languageAtCommit.push(i18n.language); }, [index]);
        return createElement('li', null, t('nav.dashboard'));
      }
      const tree = createElement('ul', null, Array.from({ length: 20 }, (_, index) => createElement(Slow, { key: index, index })));
      let slow = false;
      const island = document.createElement('astro-island');
      island.setAttribute('ssr', '');
      island.setAttribute('client', 'load');
      island.innerHTML = renderToString(tree);
      document.body.appendChild(island);
      slow = true;

      scheduleStoredLocaleAfterHydration();
      let root!: ReturnType<typeof hydrateRoot>;
      startTransition(() => { root = hydrateRoot(island, tree, { onRecoverableError: (error) => mismatches.push(error) }); });
      island.removeAttribute('ssr');

      await vi.waitFor(() => expect(i18n.language).toBe('pt-BR'), { timeout: 5_000 });
      await vi.waitFor(() => expect(languageAtCommit).toHaveLength(1), { timeout: 5_000 });
      expect(mismatches).toEqual([]);
      expect(languageAtCommit).toEqual(['en']);
      slow = false;
      act(() => root.unmount());
    });
  });

  describe('cross-island propagation', () => {
    it('re-renders every independently-mounted React root sharing the i18next singleton on changeLanguage', async () => {
      function DashboardLabel() {
        const { t } = useTranslation('common');
        return createElement('span', { 'data-testid': 'label' }, t('nav.dashboard'));
      }

      const containerA = document.createElement('div');
      const containerB = document.createElement('div');
      document.body.appendChild(containerA);
      document.body.appendChild(containerB);
      const rootA = createRoot(containerA);
      const rootB = createRoot(containerB);

      try {
        await act(async () => {
          rootA.render(createElement(DashboardLabel));
          rootB.render(createElement(DashboardLabel));
        });

        expect(containerA.textContent).toBe('Dashboard');
        expect(containerB.textContent).toBe('Dashboard');

        await loadLocale('pt-BR');
        await act(async () => {
          await i18n.changeLanguage('pt-BR');
        });

        expect(containerA.textContent).toBe('Painel');
        expect(containerB.textContent).toBe('Painel');
      } finally {
        act(() => {
          rootA.unmount();
          rootB.unmount();
        });
        containerA.remove();
        containerB.remove();
      }
    });
  });
});

describe('texts that arrive while the page speaks another language', () => {
  const whole = englishTexts.quick;

  afterEach(async () => {
    await applyLocale('en');
    addTexts({ quick: whole });
  });

  it('follow in that language, and the page is drawn again', async () => {
    delete (englishTexts as Record<string, unknown>).quick;
    await applyLocale('it-IT');
    const [key] = Object.entries(whole).find(([, value]) => typeof value === 'string')!;
    expect(i18n.hasResourceBundle('it-IT', 'quick')).toBe(false);

    const drawn = vi.fn();
    i18n.on('languageChanged', drawn);
    addTexts({ quick: whole });
    expect(i18n.t(`quick:${key}`)).toBe(whole[key]);
    await vi.waitFor(() => expect(drawn).toHaveBeenCalledWith('it-IT'));
    i18n.off('languageChanged', drawn);
    expect(i18n.hasResourceBundle('it-IT', 'quick')).toBe(true);
    expect(i18n.t(`quick:${key}`)).toBe(i18n.getResource('it-IT', 'quick', key));
  });

  it('stay English when their catalogue does not come, and the rest of the page keeps its language', async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    delete (englishTexts as Record<string, unknown>).quick;
    await applyLocale('es-419');
    vi.spyOn(i18n, 'addResourceBundle').mockImplementation(() => { throw new Error('404'); });

    addTexts({ quick: whole });
    await vi.waitFor(() => expect(reported).toHaveBeenCalled());
    expect(i18n.language).toBe('es-419');
    // The preferences of the person are applied once more: one catalogue does not turn the whole page English.
    expect(await applyLocale('es-419')).toEqual({ locale: 'es-419', usedFallback: false });
    expect(i18n.language).toBe('es-419');
    await new Promise((done) => setTimeout(done, 50));
    expect(reported.mock.calls.length).toBeLessThan(5);
  });

  it('are not asked for in a language that was never loaded', async () => {
    const drawn = vi.fn();
    i18n.on('languageChanged', drawn);
    await i18n.changeLanguage('tr-TR');
    await new Promise((done) => setTimeout(done, 1_500));
    i18n.off('languageChanged', drawn);
    expect(drawn).toHaveBeenCalledTimes(1);
    expect(i18n.hasResourceBundle('tr-TR', 'common')).toBe(false);
  });
});
