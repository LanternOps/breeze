// The English texts that are in the browser so far. i18next reads this very object (see ./index.ts), so a
// text that a file brings along is there for the first render of that file, also in a part that loads later.
//
// Imports nothing on purpose: a file adds its texts in its first line, whether i18next has started or not.

type Texts = { [key: string]: string | Texts };

export const englishTexts: Record<string, Texts> = {};

const listeners = new Set<() => void>();

function merge(into: Texts, texts: Texts): void {
  for (const [key, value] of Object.entries(texts)) {
    const there = into[key];
    if (typeof value === 'object' && typeof there === 'object') merge(there, value);
    // A copy: another file can add to this group, and must not write into the texts of this one.
    else if (typeof value === 'object') merge((into[key] = {}), value);
    else into[key] = value;
  }
}

/** `texts` by catalogue. The build puts a call of this into every file that names texts. */
export function addTexts(texts: Record<string, Texts>): void {
  const isNew = Object.keys(texts).some((namespace) => !(namespace in englishTexts));
  for (const [namespace, part] of Object.entries(texts)) merge((englishTexts[namespace] ??= {}), part);
  if (isNew) for (const listener of listeners) listener();
}

/** Tells when a file has brought a catalogue that was not there, so that the language of the person can follow. */
export function onTextsAdded(listener: () => void): void {
  listeners.add(listener);
}

/**
 * Names texts whose keys come from outside the file that reads them: from the page, or from an answer of the
 * server. The build reads the names here (./namedTexts.mjs); nothing happens at run time.
 */
export function nameTexts(..._addresses: `${string}:${string}`[]): void {}
