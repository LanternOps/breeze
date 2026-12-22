import type { ReactNode } from 'react';

/** One thing the person can do from Home: an icon, a title, an optional hint. */
export function ActionTile({
  icon,
  title,
  hint,
  onPress,
  primary = false,
}: {
  icon: ReactNode;
  title: string;
  hint?: string;
  onPress: () => void;
  primary?: boolean;
}) {
  return (
    <button type="button" className={`ws-tile${primary ? ' ws-tile-primary' : ''}`} onClick={onPress}>
      <span className="ws-tile-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="ws-tile-text">
        <span className="ws-tile-title">{title}</span>
        {hint && <span className="ws-tile-hint">{hint}</span>}
      </span>
    </button>
  );
}

const svg = (path: ReactNode) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    {path}
  </svg>
);

export const TileIcons = {
  assistant: svg(<path d="M12 3l1.8 4.6L18.5 9.4l-4.7 1.8L12 16l-1.8-4.8L5.5 9.4l4.7-1.8z" />),
  request: svg(
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 7l9 6 9-6" />
    </>,
  ),
  list: svg(<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />),
  messages: svg(<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0" />),
};
