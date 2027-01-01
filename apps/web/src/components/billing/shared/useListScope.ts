import { useOrgScope } from '@/hooks/useOrgScope';

/**
 * Names whose records a billing list shows. As the shared list tells them
 * apart: an organization, or all of them. While the organizations are read, and
 * when they cannot be, no one is chosen: those are the records of all.
 */
export function useListScope(lockedOrgId?: string): string {
  const { orgId } = useOrgScope();
  if (lockedOrgId) return `locked:${lockedOrgId}`;
  return orgId ? `org:${orgId}` : 'all';
}
