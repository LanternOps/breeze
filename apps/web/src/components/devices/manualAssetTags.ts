import { addTag } from './DeviceTagsCard';

/**
 * The tags typed into the comma-separated field of a manual asset, by the rule of
 * the device page (`addTag`). Tags the asset has already are kept as they are.
 */
export function manualAssetTags(text: string, current: readonly string[]): string[] {
  if (text === current.join(', ')) return [...current];
  return text.split(',').map((part) => part.trim()).reduce<string[]>(
    (tags, part) => (current.includes(part) && !tags.includes(part) ? [...tags, part] : addTag(tags, part)),
    [],
  );
}
