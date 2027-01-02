import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { EntityLink, type EntityLinkTone, WHOLE_ENTITY_NAME } from '../shared/EntityLink';

/**
 * The names on a request, as links to their records for a person who may open
 * them and as text for everyone else. What each record asks for: `devices:read`,
 * `tickets:read`, and `organizations:read` outside an organization's own login.
 *
 * A name is what the decision is about, so it wraps and is never cut off.
 */

/**
 * In running text a name is text: as a box of its own it took two lines for a
 * long name, and the comma after it stood alone at the start of the next one.
 */
const IN_TEXT = 'inline [&>span]:inline!';

interface NameProps {
  id: string;
  name: string;
  tone?: EntityLinkTone;
  className?: string;
  testId?: string;
}

export function DeviceName({ id, className, ...rest }: NameProps) {
  const mayOpen = usePermissions().can('devices', 'read');
  return <EntityLink kind="device" id={mayOpen ? id : ''} className={cn(WHOLE_ENTITY_NAME, IN_TEXT, className)} {...rest} />;
}

export function TicketName({ id, className, ...rest }: NameProps) {
  const mayOpen = usePermissions().can('tickets', 'read');
  return <EntityLink kind="ticket" id={mayOpen ? id : ''} className={cn(WHOLE_ENTITY_NAME, className)} {...rest} />;
}

/** `id` null: a request without an organization. */
export function OrganizationName({ id, className, ...rest }: Omit<NameProps, 'id'> & { id: string | null | undefined }) {
  const claims = useJwtClaims();
  const { can } = usePermissions();
  const mayOpen = claims.status === 'resolved' && claims.claims.scope !== 'organization' && can('organizations', 'read');
  return <EntityLink kind="org" id={mayOpen ? id ?? '' : ''} tone="muted" className={cn(WHOLE_ENTITY_NAME, className)} {...rest} />;
}
