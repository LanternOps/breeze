/** The address of the Snapshots tab on one snapshot, without the leading `#`. Its job's id names it too. */
export const buildSnapshotHash = (id: string): string => `snapshots&snapshot=${encodeURIComponent(id)}`;

/** Each folder on the way from the root to `path`, `path` included; none for the root. */
export function foldersDownTo(path: string): string[] {
  const folders: string[] = [];
  for (let i = path.indexOf('/', 1); i !== -1; i = path.indexOf('/', i + 1)) folders.push(path.slice(0, i));
  return path === '' || path === '/' ? [] : [...folders, path];
}
