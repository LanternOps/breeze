import { addTag } from './DeviceTagsCard';

/**
 * The tags typed into the comma-separated field of a manual asset, by the rule of
 * the device page (`addTag`). Tags the asset has already are kept as they are,
 * also one with a comma in it.
 */
export function manualAssetTags(text: string, current: readonly string[]): string[] {
  if (text === current.join(', ')) return [...current];
  const split = (value: string) => value.split(',').map((part) => part.trim());
  const parts = split(text);
  // The longest first, so that "a, b" is not taken for "a".
  const known = current.map((tag) => ({ tag, parts: split(tag) })).sort((a, b) => b.parts.length - a.parts.length);
  let tags: string[] = [];
  for (let at = 0; at < parts.length;) {
    const kept = known.find((one) => one.parts.every((part, offset) => parts[at + offset] === part));
    if (kept) {
      if (!tags.includes(kept.tag)) tags = [...tags, kept.tag];
      at += kept.parts.length;
    } else {
      tags = addTag(tags, parts[at]!);
      at += 1;
    }
  }
  return tags;
}
