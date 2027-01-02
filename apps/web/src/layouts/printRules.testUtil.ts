import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const printCss = readFileSync(join(import.meta.dirname, '../styles/print.css'), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//g, '');

/** What the print rules say about one element: the last rule that meets it wins here. */
export const printedStyle = (target: Element, property: string) =>
  [...printCss.replace(/^\s*@media print \{/, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => target.matches(selector!.trim()))
    .map(([, , declarations]) => new RegExp(`(?:^|;|\\s)${property}: ([^;]+);`).exec(declarations!)?.[1])
    .filter(Boolean).at(-1);

/** Hidden on paper, by itself or by what it stands in: a print rule or the class `print:hidden`. */
export const goneOnPaper = (target: Element): boolean => {
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el.classList.contains('print:hidden') || printedStyle(el, 'display') === 'none') return true;
  }
  return false;
};
