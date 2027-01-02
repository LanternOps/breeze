import type { Page } from '@playwright/test';

export type Look = {
  /** Why the page cannot be judged yet, or null. */
  notYet: string | null;
  /** A loading sign that a person can see, or null. */
  loads: string | null;
  /** What a person can read and what a screen reader says, in the order of the page. */
  says: string;
  /** The text of the page itself, without its frame. */
  content: string;
};

/** What stands on the page now. */
export function look(page: Page, language: string): Promise<Look> {
  return page.evaluate((language) => {
    const seen = (el: Element | null): boolean => el !== null && el.checkVisibility({ visibilityProperty: true });
    const textOf = (scope: Element): string[] => {
      const text: string[] = [];
      const nodes = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      while (nodes.nextNode()) {
        const around = nodes.currentNode.parentElement, words = (nodes.currentNode.textContent ?? '').trim();
        if (words && around && !around.closest('option, script, style, noscript') && seen(around)) text.push(words);
      }
      return text;
    };
    const signs = '[aria-busy="true"], [data-state-loading], .animate-pulse, .animate-spin';
    const text = textOf(document.body);
    const sign = [...document.querySelectorAll(signs)].find((el) => seen(el));
    const words = text.find((part) => /^(Loading|Lädt|Laden|Wird geladen|.* (wird|werden) geladen)\b.*(…|\.\.\.)$/.test(part));
    const controls = [...document.querySelectorAll<HTMLElement>('input, textarea, select, button, a, [aria-label]')].filter(seen).map((el) => [
      el.getAttribute('aria-label') ?? '',
      el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type) ? String(el.checked) : '',
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : '',
      // The choices of a closed list cannot be read, the chosen one can.
      el instanceof HTMLSelectElement ? [...el.selectedOptions].map((option) => option.text).join(' ') : '',
      'disabled' in el && el.disabled ? 'disabled' : '',
    ].join(' ').trim()).filter(Boolean);
    return {
      notYet: document.readyState !== 'complete' ? 'is not read to its end'
        : document.querySelector('astro-island[ssr]') ? 'an island is not alive yet'
        // Every page comes alive in English and then changes to the language of the person (lib/i18n/index.ts).
        : document.documentElement.lang !== language ? `still speaks ${document.documentElement.lang}` : null,
      loads: sign ? `<${sign.tagName.toLowerCase()} data-testid="${sign.closest('[data-testid]')?.getAttribute('data-testid') ?? ''}" class="${sign.getAttribute('class') ?? ''}">` : words ?? null,
      says: [...text, '--', ...controls].join('\n'),
      content: textOf(document.querySelector('main') ?? document.body).join('\n'),
    };
  }, language);
}
