import type { JSX, MouseEvent } from 'react';
import { cn } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';

/**
 * A user's name as a link to their row in Settings, Users: the one record a
 * user has. Plain text for a viewer who may not open that page, and for a
 * session whose user is not known.
 */
export function UserLink({ id, name }: { id: string | null | undefined; name: string }): JSX.Element {
  const { can } = usePermissions();
  if (!id || !name || !can('users', 'read')) return <span>{name}</span>;
  const href = `/settings/users#${encodeURIComponent(id)}`;
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void navigateTo(href);
  };
  return (
    <a href={href} onClick={open} className={cn(ENTITY_LINK_CLASS, 'text-foreground')} data-testid="user-record-link">
      <span className="min-w-0 truncate">{name}</span>
    </a>
  );
}
