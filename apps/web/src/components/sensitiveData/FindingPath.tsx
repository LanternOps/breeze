const HEAD = 14;
const TAIL = 30;

/** A long path without its middle: the drive or root, and the whole file name with the folders that still fit. */
export function shortFindingPath(path: string): string {
  const fromName = path.length - Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const tail = Math.max(TAIL, Math.min(fromName, path.length));
  return path.length <= HEAD + tail + 1 ? path : `${path.slice(0, HEAD)}…${path.slice(-tail)}`;
}

/** Where a finding is: in the table short, whole on hover and for a screen reader; on a phone always whole. */
export default function FindingPath({ path }: { path: string }) {
  const short = shortFindingPath(path);
  return (
    <span className="block break-all font-mono text-xs sm:w-56" title={path}>
      {short === path ? path : (
        <>
          <span aria-hidden="true" className="select-none max-sm:hidden">{short}</span>
          <span className="sm:sr-only">{path}</span>
        </>
      )}
    </span>
  );
}
