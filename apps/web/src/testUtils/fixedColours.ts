import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * Two kinds of colour are wrong in a page (DESIGN.md, "Ink Rule"): a palette
 * colour of light mode without one for dark mode (`text-blue-700`, `bg-red-50`),
 * and the bright fills `text-warning` / `text-success` as text. The ink tokens
 * (`text-warning-ink`, `CHIP_TONE`) are right in both modes.
 */
export const HUES = 'red|orange|amber|yellow|green|emerald|sky|blue|violet|purple|pink|rose|lime|teal|cyan|indigo|fuchsia|slate|gray|zinc|neutral|stone';
const LIGHT_TEXT = new RegExp(`(?:^|\\s)text-(?:${HUES})-\\d{2,3}(?:\\s|$)`);
const LIGHT_FILL = new RegExp(`(?:^|\\s)bg-(?:${HUES})-(?:50|100|200)(?:\\s|$)`);
const PALE_TEXT = /(?:^|\s)text-(?:warning|success)(?:\/\d+)?(?:\s|$)/;
/** An icon is a graphic (3:1), not text. */
export const ICON = /(?:^|\s)h-\d(?:\.5)? w-\d/;

/** Every string of a source text, and the strings inside a template's `${…}`. */
const strings = (text: string): string[] =>
  [...text.matchAll(/(["'`])((?:(?!\1)[^\n])*)\1/g)]
    .flatMap((match) => [match[2]!, ...(match[1] === '`' ? strings(match[2]!) : [])]);

export const isWrong = (classes: string): boolean =>
  !ICON.test(classes) &&
  ((LIGHT_TEXT.test(classes) && !classes.includes('dark:text-')) ||
    (LIGHT_FILL.test(classes) && !classes.includes('dark:bg-')) ||
    PALE_TEXT.test(classes));

/** Every string in a source file, class strings among them. */
export const classesOf = (path: string): string[] => {
  const text = readFileSync(path, 'utf8');
  const overSeveralLines = [...text.matchAll(/className="([^"]*\n[^"]*)"/g)].map((match) => match[1]!);
  return [...strings(text), ...overSeveralLines];
};

/** The source files below a folder, without its tests, as paths from that folder. */
export const sourceFilesOf = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|__tests__|TestKit/.test(file))
    .sort();

/** The files below a folder that have a wrong colour. */
export const wrongFilesOf = (folder: string): string[] =>
  sourceFilesOf(folder).filter((file) => classesOf(join(folder, file)).some(isWrong));
