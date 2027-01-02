import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale, i18n, scheduleStoredLocaleAfterHydration } from './index';
import { LOCALE_STORAGE_KEY, writeLocalePreference } from '../appearance';

// The web server draws every island in English. A hard load waits for hydration before it changes the
// language; a soft navigation that brings a whole new frame (sign-in page -> `/`) has to do the same.

const ISLAND = '<astro-island ssr client="load">Skip to content</astro-island>';
const FRAME = '<astro-island client="load" data-astro-transition-persist="sidebar"></astro-island>';

function beforeSwap(html: string): void {
  const newDocument = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  document.dispatchEvent(Object.assign(new Event('astro:before-swap'), { newDocument }));
}

/** Resolves once the microtasks of the swap have run: before React can draw anything. */
async function swapTo(html: string): Promise<void> {
  beforeSwap(html);
  document.body.innerHTML = html;
  document.dispatchEvent(new Event('astro:after-swap'));
  await Promise.resolve();
}

const hydrated = () => document.querySelectorAll('[ssr]').forEach((island) => island.removeAttribute('ssr'));
/** Long enough for a wrong change of the language to be seen. */
const settle = () => new Promise<void>((done) => setTimeout(done, 30));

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
    await swapTo(ISLAND + FRAME);
    expect(i18n.language).toBe('en');
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('does not change before the islands of the old page are gone', async () => {
    beforeSwap(ISLAND);
    await settle();
    expect(i18n.language).toBe('de-DE');
    // Astro takes an old island down in a listener that it adds during the swap, so after ours.
    let atUnmount = '';
    document.addEventListener('astro:after-swap', () => { atUnmount = i18n.language; }, { once: true });
    document.body.innerHTML = ISLAND;
    document.dispatchEvent(new Event('astro:after-swap'));
    expect(atUnmount).toBe('de-DE');
    await Promise.resolve();
    expect(i18n.language).toBe('en');
  });

  it('waits also when the preferences of the person are answered meanwhile, and takes those', async () => {
    await swapTo(ISLAND);
    writeLocalePreference('tr-TR');
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('tr-TR'));
  });

  it('drops a change that began before the new page came', async () => {
    const late = applyLocale('fr-FR', { loadLocale: () => settle(), changeLanguage: (locale) => i18n.changeLanguage(locale) });
    await swapTo(ISLAND);
    await late;
    expect(i18n.language).toBe('en');
  });

  it('stays as it is when the frame on screen stays', async () => {
    document.body.innerHTML = FRAME;
    await swapTo(FRAME + ISLAND);
    expect(i18n.language).toBe('de-DE');
    writeLocalePreference('tr-TR');
    await vi.waitFor(() => expect(i18n.language).toBe('tr-TR'));
  });

  it('waits for the islands of the last page when two pages follow each other', async () => {
    await swapTo(ISLAND);
    await swapTo(ISLAND);
    await settle();
    expect(i18n.language).toBe('en');
    hydrated();
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('comes at once on a page without islands', async () => {
    await swapTo('<p>plain page</p>');
    await vi.waitFor(() => expect(i18n.language).toBe('de-DE'));
  });

  it('does not wait for ever for an island that never comes alive', async () => {
    vi.useFakeTimers();
    await swapTo(ISLAND);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(i18n.language).toBe('en');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(i18n.language).toBe('de-DE');
  });

  it('is not brought early by the limit of a hard load that still waited', async () => {
    await i18n.changeLanguage('en');
    vi.useFakeTimers();
    document.body.innerHTML = ISLAND;
    scheduleStoredLocaleAfterHydration();
    await vi.advanceTimersByTimeAsync(10_000);
    await swapTo(ISLAND);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(i18n.language).toBe('en');
    await vi.advanceTimersByTimeAsync(5_500);
    expect(i18n.language).toBe('de-DE');
  });

  it('the limit of a hard load starts again with a page that keeps the frame', async () => {
    await i18n.changeLanguage('en');
    vi.useFakeTimers();
    document.body.innerHTML = FRAME + ISLAND;
    scheduleStoredLocaleAfterHydration();
    await vi.advanceTimersByTimeAsync(19_000);
    await swapTo(FRAME + ISLAND);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(i18n.language).toBe('en');
    await vi.advanceTimersByTimeAsync(15_500);
    expect(i18n.language).toBe('de-DE');
  });
});
