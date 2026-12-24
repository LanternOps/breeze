import { useEffect, useMemo } from 'react';
import { useOrgStore } from '../../stores/orgStore';
import type { LoadError } from '../shared/states';

/** The organizations a window may cover: the partner's active ones (not the hidden types). */
const HIDDEN_ORG_TYPES = new Set(['quick_support', 'unassigned_pool']);

export interface PartnerOrgs {
  orgs: Array<{ id: string; name: string }>;
  nameOf: (id: string) => string;
  /** The organizations could not be read, and none is known from before. */
  error: LoadError | null;
  reload: () => Promise<void>;
}

export function usePartnerOrgs(): PartnerOrgs {
  const organizations = useOrgStore((s) => s.organizations);
  const fetchOrganizations = useOrgStore((s) => s.fetchOrganizations);
  const failed = useOrgStore((s) => s.organizations.length === 0 && Boolean(s.error));
  const denied = useOrgStore((s) => Boolean(s.organizationsDenied));
  useEffect(() => {
    if (organizations.length === 0) void fetchOrganizations();
  }, [organizations.length, fetchOrganizations]);
  return useMemo(() => {
    const orgs = organizations
      .filter((o) => o.status === 'active' && !HIDDEN_ORG_TYPES.has((o as { type?: string }).type ?? ''))
      .map((o) => ({ id: o.id, name: o.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const names = new Map(organizations.map((o) => [o.id, o.name]));
    return {
      orgs,
      nameOf: (id: string) => names.get(id) ?? id,
      error: failed ? { kind: denied ? 'forbidden' : 'error', retryable: !denied } : null,
      reload: fetchOrganizations,
    };
  }, [organizations, failed, denied, fetchOrganizations]);
}
