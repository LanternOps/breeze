import { SETTINGS_CATALOG, type SettingsGroup } from './settingsCatalog';
import { isNavGateVisible, type NavGateContext } from './navGates';
import { PAGE_NAME_KEYS, SETTINGS_KEYWORDS } from './palettePages';
import { byRank, matchRank } from './paletteRank';

export interface SettingsSearchHit {
  id: string;
  title: string;
  description: string;
  href: string;
  group: SettingsGroup;
  /** How well it matches, smallest first (see `RANK`). */
  rank: number;
}

/** Resolves an i18n key with an English fallback (`t(key, { defaultValue, ...values })`). */
export type SettingsTranslate = (key: string, fallback: string, values?: Record<string, string>) => string;

/**
 * Settings results for the Cmd+K palette (#8365). Built from the same
 * `SETTINGS_CATALOG` the /settings index and sidebar render, filtered by the
 * same `isNavGateVisible` predicate, so a screen the nav hides never shows up in
 * search and a screen in the nav is always findable. Lives client-side because
 * labels are localized and several gates (autopay, tool sources, service-desk
 * module) are only known to the web app.
 */
export function searchSettingsCatalog(
  query: string,
  ctx: NavGateContext,
  translate: SettingsTranslate,
): SettingsSearchHit[] {
  const hits: SettingsSearchHit[] = [];
  for (const entry of SETTINGS_CATALOG) {
    // Group hubs (Settings → AI) are sidebar navigation, not settings screens.
    if (entry.sidebarOnly || !isNavGateVisible(entry, ctx)) continue;
    const title = translate(entry.labelKey, entry.name);
    const description = entry.descriptionKey ? translate(entry.descriptionKey, '') : '';
    const names = [title, entry.name, ...(PAGE_NAME_KEYS[entry.href] ?? []).map((key) => translate(key, ''))];
    const rank = matchRank(query, { names, keywords: SETTINGS_KEYWORDS[entry.id], weak: [description] });
    if (rank !== null) hits.push({ id: entry.id, title, description, href: entry.href, group: entry.group, rank });
  }
  return hits.sort(byRank);
}
