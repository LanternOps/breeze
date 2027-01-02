import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { cn } from '@/lib/utils';
import { withRequestLimit } from '@/hooks/requestLimit';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { Dialog } from '../../shared/Dialog';
import { LoadErrorState, LoadingState, readBody, StateRegion, useRead } from '../../shared/states';

interface PolicyChoice {
  id: string;
  name: string;
  mode: 'allowlist' | 'blocklist' | 'audit';
  /** Null: partner-wide. */
  orgId: string | null;
  managedByLinkId?: string | null;
}

const PAGE = 200;

/** Every active policy the person can see. */
async function readPolicies(_key: string, signal: AbortSignal): Promise<PolicyChoice[]> {
  const policies: PolicyChoice[] = [];
  for (;;) {
    const body = await withRequestLimit(signal, async (limited) =>
      readBody<{ data?: PolicyChoice[]; pagination?: { total?: number } } | null>(
        await fetchWithAuth(`/software-policies?isActive=true&limit=${PAGE}&offset=${policies.length}`, { signal: limited }),
      ));
    if (!Array.isArray(body?.data)) throw new Error('software policies: malformed response');
    policies.push(...body.data);
    if (body.data.length < PAGE || policies.length >= (body.pagination?.total ?? 0)) return policies;
  }
}

/** Asks which policy the ticked titles go to (#15264). The policy's own form does the rest. */
export function AddToPolicyDialog({
  orgId,
  onChoose,
  onClose,
}: {
  orgId: string;
  onChoose: (policyId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('policies');
  const uid = useId();
  const { isPartnerScope } = useDefaultOwnerScope();
  // Absent from an older API: then the server's answer decides.
  const mayChangePartnerWide = (useAuthStore((state) => state.user?.canManagePartnerWide) ?? true) && isPartnerScope;
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const read = useRead(`add-to-policy:${orgId}`, readPolicies, { eachRequest: true });
  // Another organization's policy, one that a configuration policy writes, and
  // a partner-wide one for a person who may not change those, cannot take these titles.
  const usable = (read.data ?? []).filter(
    (policy) => !policy.managedByLinkId && (policy.orgId === orgId || (policy.orgId === null && mayChangePartnerWide)),
  );
  const needle = query.trim().toLowerCase();
  const shown = usable.filter((policy) => policy.name.toLowerCase().includes(needle));
  const choice = shown.find((policy) => policy.id === chosen);
  const modeLabel = {
    allowlist: t('software.policyForm.allowlist'),
    blocklist: t('software.policyForm.blocklist'),
    audit: t('software.policyForm.auditOnly'),
  };

  return (
    <Dialog open onClose={onClose} title={t('software.addToPolicy.title')} labelledBy={`${uid}-title`} className="p-6">
      <form
        className="space-y-4"
        data-testid="add-to-policy"
        onSubmit={(event) => {
          event.preventDefault();
          if (choice) onChoose(choice.id);
        }}
      >
        <div className="space-y-1">
          <h2 id={`${uid}-title`} className="text-lg font-semibold">{t('software.addToPolicy.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('software.addToPolicy.meaning')}</p>
        </div>
        {usable.length > 0 && (
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={t('software.addToPolicy.search')}
            placeholder={t('software.addToPolicy.search')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            data-testid="add-to-policy-search"
          />
        )}
        <StateRegion label={t('software.addToPolicy.title')} className="max-h-80 space-y-2 overflow-y-auto">
          {read.error ? (
            <LoadErrorState
              size="sm"
              error={read.error}
              title={t('software.addToPolicy.readFailed')}
              onRetry={read.reload}
              testId="add-to-policy-error"
            />
          ) : !read.data ? (
            <LoadingState layout="rows" rows={4} testId="add-to-policy-loading" />
          ) : shown.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground" data-testid="add-to-policy-none">
              {usable.length === 0 ? t('software.addToPolicy.none') : t('software.addToPolicy.noMatch')}
            </p>
          ) : (
            shown.map((policy) => (
              <label
                key={policy.id}
                className={cn(
                  'flex cursor-pointer items-center gap-3 rounded-lg border px-4 py-3 hover:border-primary/50',
                  chosen === policy.id ? 'border-primary bg-primary/5' : 'bg-card',
                )}
              >
                <input
                  type="radio"
                  name={`${uid}-policy`}
                  checked={chosen === policy.id}
                  onChange={() => setChosen(policy.id)}
                  data-testid={`add-to-policy-choice-${policy.id}`}
                />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{policy.name}</span>
                <span className="text-xs text-muted-foreground">
                  {modeLabel[policy.mode]}
                  {policy.orgId === null && ` · ${t('software.policyForm.allOrganizations')}`}
                </span>
              </label>
            ))
          )}
        </StateRegion>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-10 rounded-md border px-4 text-sm font-medium hover:bg-muted">
            {t('common:actions.cancel')}
          </button>
          <button
            type="submit"
            disabled={!choice}
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            data-testid="add-to-policy-submit"
          >
            {t('software.addToPolicy.open')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
