import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale, i18n, loadLocale, scheduleStoredLocaleAfterHydration } from './index';
import { LOCALE_STORAGE_KEY, writeLocalePreference } from '../appearance';

// The web server draws every island in English. A hard load waits for hydration before it changes the
// language; a soft navigation that brings a whole new frame (sign-in page -> `/`) has to do the same.

const ISLAND = '<astro-island ssr client="load">Skip to content</astro-island>';
const FRAME = '<astro-island client="load" data-astro-transition-persist="sidebar"></astro-island>';

function swapTo(html: string): void {
  const newDocument = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  document.dispatchEvent(Object.assign(new Event('astro:before-swap'), { newDocument }));
  document.body.innerHTML = html;
  document.dispatchEvent(new Event('astro:after-swap'));
}

const hydrated = () => document.querySelectorAll('[ssr]').forEach((island) => island.removeAttribute('ssr'));
/** Long enough for a wrong change of the language to be seen. */
const settle = () => new Promise<void>((done) => setTimeout(done, 30));

describe('the language while the first page hydrates', () => {
  beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    await loadLocale('de-DE');
    await applyLocale('en');
    document.body.innerHTML = ISLAND;
  });

  afterEach(async () => {
    vi.useRealTimers();
    hydrated();
    await settle();
    document.body.innerHTML = '';
    localStorage.clear();
    await applyLocale('en');
  });

  it('waits also when the preferences of the person are answered before every island is alive', async () => {
    scheduleStoredLocaleAfterHydration();
    writeLocalePreference('de-DE');
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('follows a change at once when every island is alive', async () => {
    scheduleStoredLocaleAfterHydration();
    hydrated();
    await settle();
    writeLocalePreference('de-DE');
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('does not wait for ever for an island that never comes alive', async () => {
    vi.useFakeTimers();
    scheduleStoredLocaleAfterHydration();
    writeLocalePreference('de-DE');
    await vi.advanceTimersByTimeAsync(19_000);
    expect(i18n.language).toBe('en');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(i18n.language).toBe('de-DE');
  });
});

describe('the language while a new frame hydrates', () => {
  beforeEach(async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await applyLocale('de-DE');
    document.body.innerHTML = '<form>sign-in page</form>';
  });

  afterEach(async () => {
    vi.useRealTimers();
    hydrated();
    await settle();
    document.body.innerHTML = '';
    localStorage.clear();
    await applyLocale('en');
  });

  it('is the one the server drew until every island is alive, then the stored one', async () => {
    swapTo(ISLAND + FRAME);
    expect(i18n.language).toBe('en');
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('waits also when the preferences of the person are answered meanwhile, and takes those', async () => {
    swapTo(ISLAND);
    writeLocalePreference('tr-TR');
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('tr-TR'));
  });

  it('drops a change that began before the new page came', async () => {
    const late = applyLocale('fr-FR', { loadLocale: () => settle(), changeLanguage: (locale) => i18n.changeLanguage(locale) });
    swapTo(ISLAND);
    await late;
    expect(i18n.language).toBe('en');
  });

  it('drops the change that the first page still had planned when the new page comes', async () => {
    await i18n.changeLanguage('en');
    let firstPageIsAlive = () => {};
    scheduleStoredLocaleAfterHydration((task) => { firstPageIsAlive = task; });
    swapTo(ISLAND);
    firstPageIsAlive();
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('stays as it is when the frame on screen stays', async () => {
    document.body.innerHTML = FRAME;
    swapTo(FRAME + ISLAND);
    expect(i18n.language).toBe('de-DE');
    writeLocalePreference('tr-TR');
    await vi.waitFor(() => expect(i18n.language).toBe('tr-TR'));
  });

  it('waits for the islands of the last page when two pages follow each other', async () => {
    swapTo(ISLAND);
    swapTo(ISLAND);
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('comes at once on a page without islands', async () => {
    swapTo('<p>plain page</p>');
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('does not wait for ever for an island that never comes alive', async () => {
    vi.useFakeTimers();
    swapTo(ISLAND);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(i18n.language).toBe('en');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(i18n.language).toBe('de-DE');
  });
});
