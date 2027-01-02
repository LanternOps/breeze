import type { JSX } from 'react';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { useOrgStore } from '@/stores/orgStore';
import { EntityLink, type EntityLinkProps } from '../shared/EntityLink';

/** An organization's name: it opens the organization for a person who may open it, and is text for others. */
export function OrgName({ id, name, ...rest }: { id: string | null | undefined; name: string } & Pick<EntityLinkProps, 'tone' | 'className' | 'testId'>): JSX.Element {
  const opens = useOpensRecords();
  return <EntityLink kind="org" id={opens.org && id ? id : ''} name={name} {...rest} />;
}

/**
 * The organization that owns a record, for a list with records of several
 * organizations. Nothing where the name is not known: an id says nothing.
 */
export function OwnerOrgName({ orgId, testId }: { orgId: string | null | undefined; testId: string }): JSX.Element | null {
  const name = useOrgStore((state) => {
    const organizations = state?.organizations;
    return orgId && Array.isArray(organizations) ? organizations.find((org) => org.id === orgId)?.name : undefined;
  });
  if (!name) return null;
  return <span className="min-w-0 max-w-full text-xs font-normal" data-testid={testId}><OrgName id={orgId} name={name} tone="muted" /></span>;
}

/** Stands for the name while the sentence is translated. */
const SLOT = '\u0000';

/**
 * A translated sentence with an organization's name in it. `children` gets what
 * to put in the name's place: `{(org) => t('key', { org })}`.
 */
export function OrgInText({ id, name, tone = 'primary', children }: {
  id: string | null | undefined;
  name: string;
  tone?: EntityLinkProps['tone'];
  children: (org: string) => string;
}): JSX.Element {
  const [before, ...after] = children(SLOT).split(SLOT);
  // A translation without the name keeps its sentence.
  if (after.length === 0) return <>{before}</>;
  return <>{before}<OrgName id={id} name={name} tone={tone} className="min-h-0" />{after.join(name)}</>;
}
