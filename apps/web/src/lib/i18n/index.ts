// Shared i18next instance for all React islands.
//
// Namespaces are auto-registered from apps/web/src/locales/<locale>/<ns>.json:
// English is there before the first render (and is the fallback language): all of it
// (./everyText.ts), or, when the build uses ./textsForEachFile.mjs, the texts that the
// files of the page name. Every other locale is code-split and loaded on demand.
//
// React islands render English on the server (eager resources); the resolved
// client locale applies after hydration. The `.astro` shells (titles, static
// headings) render in the request's locale via `tServer` (./server.ts).
import i18next, { type Resource } from 'i18next';
import { initReactI18next } from 'react-i18next';
import { createElement, startTransition, useEffect } from 'react';
import * as Sentry from '@sentry/astro';
import {
  readResolvedLocalePreference,
  subscribeLocale,
  writeLocalePreference,
  type LocalePreference,
} from '../appearance';
import { getPageItemPrefix } from '../pageItemName';
import './everyText';
import { englishTexts, nameTexts, onTextsAdded } from './loadedTexts';

// The key of the title comes from the page (`titleKey`).
nameTexts('pages:titles');

const lazyLocales = import.meta.glob([
  '../../locales/*/*.json',
  '!../../locales/en/*.json',
]);

function parseLocalePath(path: string): { locale: string; ns: string } | null {
  const match = path.match(/locales\/([^/]+)\/([^/]+)\.json$/);
  return match ? { locale: match[1], ns: match[2] } : null;
}

/** `de-DE/settings`: the catalogues of other languages that are here. */
const loadedCatalogues = new Set<string>();
/** Languages whose catalogues were all here once. A catalogue that does not come later is no reason to leave them. */
const usableLocales = new Set<LocalePreference>();
const localeLoadPromises = new Map<LocalePreference, Promise<void>>();
// `${ns}:${key}` pairs already reported this session, so a repeatedly
// re-rendered component with a missing key doesn't spam console/Sentry.
const reportedMissingKeys = new Set<string>();

/** Rendered by the Astro layouts for a page with `titleKey` (a `pages` key). */
export const TITLE_KEY_META_NAME = 'breeze-title-key';

/**
 * Keep browser-owned metadata aligned with the language rendered by React islands.
 * Runs at start-up, on every language change and on `astro:page-load`.
 *
 * The server renders `<title>` in the locale it was given (the locale cookie,
 * else Accept-Language). When that is not the reader's language, for example
 * the first page after sign-in on a new browser, the title is re-translated
 * here from the page's own `titleKey` (#12619). Pages that set a literal
 * `title` instead keep it.
 *
 * The title is left alone while i18next is not yet on the locale the page is
 * meant to show (the stored locale applies only after hydration), so a title
 * the server already rendered in that locale is not flipped to English first.
 */
export function syncDocumentLocaleMetadata(targetDocument: Document = document): void {
  const locale = i18next.resolvedLanguage ?? i18next.language ?? 'en';
  targetDocument.documentElement.lang = locale;

  const intendedLocale = fallbackFormattingLocale ?? readResolvedLocalePreference();
  if (i18next.language !== intendedLocale) return;

  const titleKey = targetDocument
    .querySelector<HTMLMetaElement>(`meta[name="${TITLE_KEY_META_NAME}"]`)
    ?.content.trim();
  if (titleKey) {
    const itemPrefix = getPageItemPrefix() ?? '';
    targetDocument.title = `${itemPrefix}${i18next.t(/* i18n-dynamic */ titleKey, { ns: 'pages' })} | Breeze RMM`;
  }
}

/**
 * Astro clears an island's `ssr` marker as soon as hydration is *dispatched* —
 * not when React has committed it. React hydrates concurrently (inside
 * `startTransition`), so its commit lands in a later scheduler task. Switching
 * the shared i18next language on the marker alone therefore fires MID-hydration:
 * the SSR DOM still holds English while the reconciling tree renders the stored
 * locale, and React aborts hydration with "server rendered text didn't match"
 * and re-renders every island from scratch.
 *
 * Neither an idle callback nor a timeout is late enough: the browser finds idle
 * time between two slices of React's work, before the commit. So React itself
 * says when: it takes up its roots in the order they were scheduled, and a root
 * of our own, scheduled last and at the same priority, commits after the islands.
 */
function afterHydrationCommit(task: () => void): void {
  import('react-dom/client').then(({ createRoot }) => {
    const root = createRoot(document.createElement('div'));
    function LastInLine() {
      useEffect(() => {
        task();
        // A root cannot be taken down inside its own commit.
        setTimeout(() => root.unmount(), 0);
      }, []);
      return null;
    }
    startTransition(() => root.render(createElement(LastInLine)));
  }).catch(() => setTimeout(task, 0));
}

const hasPendingIslands = (): boolean =>
  document.querySelector('astro-island[ssr][client="load"], astro-island[ssr][client="idle"]') !== null;

function scheduleAfterAstroHydration(task: () => void): void {
  const runAfterCommit = () => afterHydrationCommit(task);

  if (!hasPendingIslands()) {
    runAfterCommit();
    return;
  }

  const observer = new MutationObserver(() => {
    if (hasPendingIslands()) return;
    observer.disconnect();
    runAfterCommit();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['ssr'],
    subtree: true,
  });

  // Close the query/observe race if the final island hydrated between them.
  if (!hasPendingIslands()) {
    observer.disconnect();
    runAfterCommit();
  }
}

/** Apply the persisted locale after Astro's SSR islands finish hydrating. */
export function scheduleStoredLocaleAfterHydration(
  schedule: (task: () => void) => unknown = scheduleAfterAstroHydration,
): void {
  // English is what the server drew. Once the islands are alive, a change comes through `subscribeLocale`.
  if (!hasPendingIslands() && readResolvedLocalePreference() === i18next.language) return;
  // The preferences of the person can be answered before the last island is alive: they wait as well.
  const finish = holdLanguage();
  schedule(finish);
  setTimeout(finish, NEW_FRAME_WAIT_MS);
}

/**
 * Longest wait for the islands of a new frame: one whose code never loads keeps its `ssr` marker for
 * ever. Long, because a language that changes before a slow line has brought the code is the mismatch again.
 */
const NEW_FRAME_WAIT_MS = 20_000;
/** Set while the islands of a page with a new frame hydrate; `locale` is what was asked for meanwhile. */
let newFrame: { locale?: LocalePreference } | null = null;

/** Keeps the language until the returned function is called. Of two pages in a row, the last one counts. */
function holdLanguage(): () => void {
  const frame: { locale?: LocalePreference } = {};
  newFrame = frame;
  return () => {
    if (newFrame !== frame) return;
    newFrame = null;
    const resolved = frame.locale ?? readResolvedLocalePreference();
    if (resolved !== i18next.language) void applyLocale(resolved);
  };
}

/**
 * A soft navigation that brings a whole new frame (the sign-in page leads to `/`) is a first load
 * in an old runtime: the server drew every island in English, and i18next already speaks the
 * reader's language. So it goes back to English before the page is swapped in, and the language
 * follows after hydration, as on a hard load. Where the frame on screen stays
 * (`transition:persist`), it keeps its language.
 */
function startNewFrameInEnglish(event: Event): void {
  const incoming = (event as Event & { newDocument?: Document }).newDocument;
  if (!incoming) return;
  const persisted = (of: Document) =>
    [...of.querySelectorAll('[data-astro-transition-persist]')].map(el => el.getAttribute('data-astro-transition-persist'));
  const kept = new Set(persisted(document));
  if (persisted(incoming).some(name => kept.has(name))) return;

  const finish = holdLanguage();
  latestLocaleRequest += 1; // a change that is still loading must not land in the middle
  if (i18next.language !== 'en') void i18next.changeLanguage('en');

  document.addEventListener('astro:after-swap', () => {
    scheduleAfterAstroHydration(finish);
    setTimeout(finish, NEW_FRAME_WAIT_MS);
  }, { once: true });
}

/** The catalogues that are not here in `locale`: those that the page reads in English, or with `all` every one. */
function missingCatalogues(locale: LocalePreference, all = false) {
  return Object.entries(lazyLocales).flatMap(([path, load]) => {
    const parsed = parseLocalePath(path);
    if (parsed?.locale !== locale || (!all && !(parsed.ns in englishTexts)) || loadedCatalogues.has(`${locale}/${parsed.ns}`)) return [];
    return [{ ns: parsed.ns, load }];
  });
}

/** Loads what it can, and answers with the first fault. */
async function loadCatalogues(locale: LocalePreference, missing: ReturnType<typeof missingCatalogues>): Promise<{ error: unknown } | null> {
  const results = await Promise.allSettled(missing.map(async ({ ns, load }) => {
    const mod = (await load()) as { default: Record<string, unknown> };
    i18next.addResourceBundle(locale, ns, mod.default, true, true);
    loadedCatalogues.add(`${locale}/${ns}`);
  }));
  const failed = results.find((result) => result.status === 'rejected');
  return failed ? { error: failed.reason } : null;
}

/**
 * Idempotently load into i18next, in `locale`, the catalogues that the page reads. Rejects only when the
 * language was never usable: later, a catalogue that does not come leaves its own texts English, no others.
 */
export function loadLocale(locale: LocalePreference): Promise<void> {
  const inFlight = localeLoadPromises.get(locale);
  if (inFlight) return inFlight;
  if (missingCatalogues(locale).length === 0) return Promise.resolve();

  const load = async () => {
    // Again and again: a part that arrives meanwhile can bring a catalogue more.
    for (let missing = missingCatalogues(locale); missing.length > 0; missing = missingCatalogues(locale)) {
      const failed = await loadCatalogues(locale, missing);
      if (!failed) continue;
      if (!usableLocales.has(locale)) throw failed.error;
      defaultLocaleRuntimeDependencies.reportError?.(new Error(`i18n: failed to load more of "${locale}"`, { cause: failed.error }), locale);
      return;
    }
    usableLocales.add(locale);
  };
  const loadPromise = load().finally(() => {
    if (localeLoadPromises.get(locale) === loadPromise) {
      localeLoadPromises.delete(locale);
    }
  });

  localeLoadPromises.set(locale, loadPromise);
  return loadPromise;
}

/**
 * A part that loads later brings its English texts itself. In another language it is English until its
 * catalogue is here, and is then drawn again.
 */
async function followInLanguage(): Promise<void> {
  const locale = i18next.language as LocalePreference;
  // A language that nobody loaded is not ours to complete (`applyLocale` loads before it changes).
  if (!usableLocales.has(locale) || missingCatalogues(locale).length === 0) return;
  const before = loadedCatalogues.size;
  await loadLocale(locale);
  // Only for something new: each change runs this again, and every effect that depends on `t`.
  if (i18next.language === locale && loadedCatalogues.size > before) await i18next.changeLanguage(locale);
}

/**
 * Brings the other catalogues of a language once the page is calm, so that the next part finds its own here:
 * it is then never English first, and the page needs no second change of the language, which would make effects
 * that depend on `t` run again in the middle of the work (./useStableT.ts).
 */
function completeWhenCalm(locale: LocalePreference): void {
  if (missingCatalogues(locale, true).length === 0) return;
  const start = () => {
    // A fault is silent here: whoever needs the catalogue asks for it again, and then it is reported.
    if (i18next.language === locale) void loadCatalogues(locale, missingCatalogues(locale, true));
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 5_000 });
  else setTimeout(start, 1_000);
}

type LocaleRuntimeDependencies = {
  loadLocale: (locale: LocalePreference) => Promise<void>;
  changeLanguage: (locale: LocalePreference) => Promise<unknown>;
  // `locale` names the locale whose load/apply attempt this report describes
  // (the fallback report below passes 'en', since that's what failed there).
  reportError?: (error: unknown, locale: LocalePreference) => void;
};

// Sentry's ignoreErrors filters chunk-load failures by message
// (/Failed to fetch dynamically imported module/), so a raw captureException
// of the original error would be silently dropped. Callers wrap the original
// error in a distinct `i18n: ...` message before it reaches here so it
// survives that filter and shows up as an actionable, taggable event.
const defaultLocaleRuntimeDependencies: LocaleRuntimeDependencies = {
  loadLocale,
  changeLanguage: locale => i18next.changeLanguage(locale),
  reportError: (error, locale) => {
    console.error(`Failed to apply locale "${locale}".`, error);
    Sentry.captureException(error, { tags: { source: 'i18n-locale-load', locale } });
  },
};

let latestLocaleRequest = 0;
let localeChangeQueue: Promise<void> = Promise.resolve();
// A failed lazy-locale request can leave the persisted preference pointing at
// a locale whose resources are unavailable. In that case formatters must
// follow the language actually rendered by i18next, not the stored preference.
// This override is cleared synchronously when a new request begins so an
// explicit preference still affects number/date formatting immediately while
// its locale chunk is loading.
let fallbackFormattingLocale: LocalePreference | undefined;

/** @internal Formatting bridge for the lazy-locale fallback state. */
export function getFallbackFormattingLocale(): LocalePreference | undefined {
  return fallbackFormattingLocale;
}

async function changeLanguageIfLatest(
  requestId: number,
  locale: LocalePreference,
  dependencies: LocaleRuntimeDependencies
): Promise<void> {
  const change = localeChangeQueue.then(async () => {
    if (requestId !== latestLocaleRequest) return;
    await dependencies.changeLanguage(locale);
  });
  // Keep later requests moving even if an injected/runtime change rejects.
  localeChangeQueue = change.catch(() => undefined);
  await change;
}

export type ApplyLocaleResult = {
  locale: LocalePreference;
  /** True when THIS call's own attempt to apply `locale` failed and it dispatched the English fallback. */
  usedFallback: boolean;
};

/**
 * @internal Exported so the asynchronous request coordinator can be tested.
 *
 * Race semantics: the resolved value always describes the outcome of THIS
 * call's own attempt to load/apply `locale` — not necessarily the language
 * i18next ends up rendering, since a newer `applyLocale` call can supersede
 * this one at any await point (see `changeLanguageIfLatest`).
 * - `usedFallback: false` means this call's own load+changeLanguage for
 *   `locale` ran to completion without throwing. That includes the case
 *   where a newer request had already taken over by the time this call's
 *   change would have applied: `changeLanguageIfLatest` no-ops rather than
 *   throwing, so nothing failed under this call's authority.
 * - `usedFallback: true` means this call itself hit a load/change failure
 *   for `locale` while it still owned the request, and it dispatched the
 *   English fallback (regardless of whether that fallback itself fully
 *   applied — see the inner catch below).
 * - If a newer request had already superseded this one *before* the failure
 *   occurred, this call defers entirely (no fallback dispatched, since the
 *   newer request owns that) and resolves with `usedFallback: false`.
 * Callers that need the currently-rendered language should read
 * `i18n.language` / `i18n.resolvedLanguage` after awaiting, not infer it
 * from this return value alone.
 */
export async function applyLocale(
  locale: LocalePreference,
  dependencies: LocaleRuntimeDependencies = defaultLocaleRuntimeDependencies
): Promise<ApplyLocaleResult> {
  const requestId = ++latestLocaleRequest;
  fallbackFormattingLocale = undefined;

  try {
    await dependencies.loadLocale(locale);
    await changeLanguageIfLatest(requestId, locale, dependencies);
    completeWhenCalm(locale);
    return { locale, usedFallback: false };
  } catch (error) {
    // A stale failure must never undo a newer locale request. If the latest
    // locale cannot load, deterministically retain/switch to eager English.
    if (requestId !== latestLocaleRequest) return { locale, usedFallback: false };
    dependencies.reportError?.(
      new Error(`i18n: failed to load locale "${locale}"`, { cause: error }),
      locale
    );
    try {
      await dependencies.loadLocale('en');
      await changeLanguageIfLatest(requestId, 'en', dependencies);
      if (requestId === latestLocaleRequest) fallbackFormattingLocale = 'en';
    } catch (fallbackError) {
      // Locale changes are best-effort UI state and must not create an
      // unhandled rejection in appearance-store subscribers — but the double
      // failure (requested locale AND English fallback both unavailable)
      // still needs to reach telemetry instead of vanishing into an empty
      // catch.
      dependencies.reportError?.(
        new Error('i18n: fallback to English failed', { cause: fallbackError }),
        'en'
      );
    }
    return { locale, usedFallback: true };
  }
}

if (!i18next.isInitialized) {
  void i18next.use(initReactI18next).init({
    // The same object, not a copy: what a file adds later is there at once.
    resources: { en: englishTexts } as Resource,
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'common',
    interpolation: { escapeValue: false },
    initAsync: false,
    returnNull: false,
    saveMissing: true,
    missingKeyHandler: (lngs, ns, key) => {
      try {
        const dedupeKey = `${ns}:${key}`;
        if (reportedMissingKeys.has(dedupeKey)) return;
        reportedMissingKeys.add(dedupeKey);

        if (import.meta.env.PROD) {
          Sentry.captureMessage('[i18n] missing key', {
            level: 'warning',
            tags: { ns, key, lngs: lngs.join(',') },
          });
        } else {
          console.warn(`[i18n] missing key: ${ns}:${key}`);
        }
      } catch {
        // Telemetry must never break translation lookups.
      }
    },
  });

  if (typeof window !== 'undefined') {
    const syncMetadata = () => syncDocumentLocaleMetadata();
    i18next.on('languageChanged', syncMetadata);
    document.addEventListener('astro:page-load', syncMetadata);
    syncMetadata();

    // Astro renders islands on the server with eager English resources. Applying
    // a stored non-English locale during module evaluation lets the client race
    // ahead of React hydration and guarantees text/attribute mismatches. Astro
    // removes each island's `ssr` marker when hydration completes; wait for all
    // eager/idle islands before switching the shared runtime.
    scheduleStoredLocaleAfterHydration();
    document.addEventListener('astro:before-swap', startNewFrameInEnglish);
  }
  onTextsAdded(() => void followInLanguage());
  i18next.on('languageChanged', () => void followInLanguage());
  subscribeLocale(locale => {
    if (newFrame) newFrame.locale = locale;
    else void applyLocale(locale);
  });
}

export const i18n = i18next;

/** Persist the console language; the appearance subscriber switches i18next. */
export function setLocale(locale: LocalePreference): void {
  writeLocalePreference(locale);
}
