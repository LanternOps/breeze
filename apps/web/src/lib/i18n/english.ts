import i18next, { type ResourceKey } from 'i18next';

const early: [string, ResourceKey][] = [];

/** Called by the modules that `englishTexts.mjs` generates, some of them before i18next is ready. */
export function addEnglish(ns: string, texts: ResourceKey): void {
  if (!i18next.isInitialized) early.push([ns, texts]);
  // Merged: a namespace can arrive in parts. The texts are never changed, so no copy.
  else i18next.addResourceBundle('en', ns, texts, true, true, { silent: true, skipCopy: true });
}

export function addEarlyEnglish(): void {
  for (const [ns, texts] of early.splice(0)) addEnglish(ns, texts);
}
