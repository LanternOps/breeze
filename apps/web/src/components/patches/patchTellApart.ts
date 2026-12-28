// Distinct catalog entries can share a title (#9533): one update id per OS
// build, or the same app from two feeds. Where a title stands more than once,
// its version and its id say which is which.
import type { TFunction } from 'i18next';
import type { Patch } from './PatchList';

type Named = Pick<Patch, 'title' | 'version' | 'externalId'>;
const keyOf = (patch: Named) => patch.title.trim().toLowerCase();

/** Says of a patch what tells it apart from another one among `patches` with its title, or null when it is the only one. */
export function tellApart(t: TFunction<'patches'>, patches: readonly Named[]): (patch: Named) => string | null {
  const counts = new Map<string, number>();
  for (const patch of patches) counts.set(keyOf(patch), (counts.get(keyOf(patch)) ?? 0) + 1);
  return (patch) => {
    if ((counts.get(keyOf(patch)) ?? 0) < 2) return null;
    const parts = [
      patch.version ? t('patches:patchList.disambiguator.version', { version: patch.version }) : null,
      patch.externalId ? t('patches:patchList.disambiguator.id', { id: patch.externalId }) : null,
    ].filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join(' · ') : null;
  };
}

/** The titles of `patches` in their order, each with what tells it apart where it repeats among them. */
export function titlesApart(t: TFunction<'patches'>, patches: readonly Named[]): string[] {
  const apart = tellApart(t, patches);
  return patches.map((patch) => {
    const more = apart(patch);
    return more === null ? patch.title : `${patch.title} · ${more}`;
  });
}
