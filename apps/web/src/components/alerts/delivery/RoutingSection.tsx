import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { ENTITY_LINK_CLASS, EntityLink } from '../../shared/EntityLink';
import { ScopeBadge } from '../../shared/ScopeBadge';
import { MissingValue } from '../../shared/states/MissingValue';
import { NoMatchState } from '../../shared/states/NoMatchState';
import { ActionError } from '../../../lib/runAction';
import { useCloseWhenSiteLimited } from '../../../lib/siteLimit';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { DeliverySearch, useDeliverySearch } from './DeliverySearch';
import { DiscardQuestion, LinkFailed } from './RecordFormParts';
import { deliveryRecordLink, useRecordForm } from './useDeliveryHash';
import type { ChannelChoice } from './useDeliveryResource';
import { useUnlistedChannels } from './useUnlistedChannels';
import RoutingRuleDrawer, { type RoutingDrawerValues } from './RoutingRuleDrawer';
import {
  orderRoutingRules, runDefaultRowSave, runRoutingRuleDelete, runRoutingRuleSave,
  canEditEscalationPolicy, isEditableRoutingRule, isPartnerRail, type EscalationPolicy, type RoutingRule, type EditableRoutingRule,
} from './deliveryActions';

type DrawerState =
  | { kind: 'closed' }
  | { kind: 'rule'; rule: EditableRoutingRule | null }
  | { kind: 'default'; ownerScope: 'organization' | 'partner'; row: EditableRoutingRule | null; prefillFrom: RoutingRule | null };

export default function RoutingSection({ rules, channels, policies, siteLimited = false, siteLimitUnknown = false, mayWrite = true, mayWriteUnknown = false, currentOrgId, isPartnerScope, defaultOwnerScope, onChanged, onUnauthorized }: {
  rules: RoutingRule[];
  channels: ChannelChoice[];
  policies: EscalationPolicy[];
  /** The person is limited to some sites: they change the rules of their own sites, and not the one for everything else. */
  siteLimited?: boolean;
  /** Nobody knows (yet) whether they are: a rule for everything else that is not there may have been kept back. */
  siteLimitUnknown?: boolean;
  /** False for a person without the right to change alerts: they read what is there, in locked forms. */
  mayWrite?: boolean;
  /** Nobody knows yet whether they have it: nothing is offered, and no form opens. */
  mayWriteUnknown?: boolean;
  currentOrgId: string | null;
  isPartnerScope: boolean;
  defaultOwnerScope: 'organization' | 'partner';
  onChanged: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const { t } = useTranslation('alerts');
  const [localDrawer, setDrawer] = useState<DrawerState>({ kind: 'closed' });
  const canEditRow = (rule: RoutingRule): rule is EditableRoutingRule => isEditableRoutingRule(rule)
    && (rule.orgId !== null || (isPartnerScope && currentOrgId === null));
  // The rule whose form is open is in the address, so a link can open it.
  const form = useRecordForm('rule', (id) => rules.filter(canEditRow).find((r) => r.id === id && !r.isDefault));
  const editing = form.record;
  const drawer: DrawerState = localDrawer.kind === 'closed' && editing ? { kind: 'rule', rule: editing } : localDrawer;
  const reading = !mayWrite && !mayWriteUnknown;
  const drawerOpen = drawer.kind !== 'closed' && !mayWriteUnknown && !(siteLimited && drawer.kind === 'default');
  const [dirty, setDirty] = useState(false);
  const [askingDiscard, setAskingDiscard] = useState(false);
  const closeDrawer = () => { setAskingDiscard(false); setDrawer({ kind: 'closed' }); setDirty(false); form.close(); };
  const requestClose = () => { if (dirty) setAskingDiscard(true); else closeDrawer(); };
  // Only the form that the address opened can lose its record to the address.
  const inAddress = localDrawer.kind === 'closed';
  const { setUnsaved } = form;
  const handleDirtyChange = useCallback((value: boolean) => { setDirty(value); setUnsaved(value && inAddress); }, [inAddress, setUnsaved]);
  const siteNames = useSiteNames(currentOrgId, rules.some((r) => (r.conditions.siteIds?.length ?? 0) > 0));
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<EditableRoutingRule | null>(null);
  const [error, setError] = useState<string>();
  // Hidden only, the form would still count as the open one, and no rule could be opened.
  const defaultOpen = localDrawer.kind === 'default';
  useCloseWhenSiteLimited(siteLimited, defaultOpen || deleting?.isDefault === true, () => {
    if (defaultOpen) { setAskingDiscard(false); setDrawer({ kind: 'closed' }); setDirty(false); }
    if (deleting?.isDefault) setDeleting(null);
  });
  // What can be read stays open, as it is saved.
  const creating = localDrawer.kind === 'rule';
  useCloseWhenSiteLimited(reading, creating || dirty || askingDiscard || deleting !== null, () => {
    setDeleting(null);
    if (creating || form.left) { closeDrawer(); return; }
    setAskingDiscard(false); setDirty(false); setUnsaved(false);
  });

  const ordered = useMemo(() => orderRoutingRules(rules.filter((r) => !r.isDefault)), [rules]);
  const orgDefault = rules.find((r): r is EditableRoutingRule => isEditableRoutingRule(r) && r.isDefault && r.orgId === currentOrgId && r.orgId !== null) ?? null;
  const partnerDefault = rules.find((r) => r.isDefault && isPartnerRail(r)) ?? null;
  // Org view: the org row shadows the partner row. All-orgs view: the partner row.
  const orgView = currentOrgId !== null;
  const effectiveDefault = orgView ? (orgDefault ?? partnerDefault) : partnerDefault;
  // Only the server says that a channel is deleted: the list may hold less than all the live ones.
  const isDeleted = (rule: RoutingRule, id: string) => rule.missingChannelIds?.includes(id) === true;
  const allDeleted = (rule: RoutingRule) => rule.channelIds.length > 0 && rule.channelIds.every((id) => isDeleted(rule, id));
  const unlistedName = useUnlistedChannels(rules.flatMap((rule) => rule.channelIds.filter((id) => !isDeleted(rule, id) && !channels.some((c) => c.id === id))));
  const drawerRule = drawer.kind === 'rule' ? drawer.rule : drawer.kind === 'default' ? drawer.row ?? drawer.prefillFrom : null;
  /** The name of a live channel; null when it cannot be known. */
  const liveName = (id: string) => {
    const listed = channels.find((c) => c.id === id);
    if (listed) return listed.name;
    const unlisted = unlistedName(id);
    return unlisted === 'unknown' ? null : unlisted.name;
  };
  const channelNames = (rule: RoutingRule) => rule.channelIds.map((id) => (isDeleted(rule, id)
    ? t('deliveryPage.routing.deletedChannel') : liveName(id) ?? t('common:stateParts.missing.unknown')));
  const channelItem = (rule: RoutingRule, id: string) => {
    if (isDeleted(rule, id)) return <span data-testid="routing-deleted-channel" className="font-medium text-warning">{t('deliveryPage.routing.deletedChannel')}</span>;
    const name = liveName(id);
    const listed = channels.find((c) => c.id === id);
    return name === null ? <MissingValue reason="unknown" />
      : <RecordName hashKey="channel" id={id} name={name} opens={!siteLimited && listed !== undefined && !listed.inherited} />;
  };
  const channelList = (rule: RoutingRule) => rule.channelIds.map((id, i) => <Fragment key={`${i}-${id}`}>{i > 0 && ', '}{channelItem(rule, id)}</Fragment>);
  const noLiveChannels = <span data-testid="routing-no-live-channels" className="inline-flex items-center rounded-full border border-warning/30 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning">{t('deliveryPage.routing.noLiveChannels')}</span>;
  const policyName = (id: string | null) => (id ? policies.find((p) => p.id === id)?.name ?? id.slice(0, 8) : null);
  const search = useDeliverySearch('ruleq', ordered, (rule) => [
    rule.name, ...matchTexts(rule, t), ...(rule.conditions.siteIds ?? []).map((id) => siteNames.sites?.get(id)),
    ...channelNames(rule), policyName(rule.escalationPolicyId),
  ]);
  const policyLink = (id: string) => {
    const policy = policies.find((p) => p.id === id);
    return <RecordName hashKey="escalation" id={id} name={policyName(id) ?? ''} opens={!!policy && canEditEscalationPolicy(policy, { currentOrgId, isPartnerScope })} />;
  };

  const run = async (fn: () => Promise<void>, fallback: string) => {
    setSaving(true); setError(undefined);
    try { await fn(); await onChanged(); closeDrawer(); setDeleting(null); }
    catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) setError(err instanceof Error ? err.message : fallback);
    } finally { setSaving(false); }
  };

  const saveFromDrawer = (values: RoutingDrawerValues) => {
    if (drawer.kind === 'default') {
      return run(() => runDefaultRowSave({
        ...(drawer.ownerScope === 'partner' ? { ownerScope: 'partner' as const } : {}),
        channelIds: values.channelIds, escalationPolicyId: values.escalationPolicyId,
      }, { onUnauthorized }), t('deliveryPage.routing.failedToSaveDefault'));
    }
    if (drawer.kind === 'rule') {
      const existing = drawer.rule;
      return run(() => runRoutingRuleSave({
        ...(existing ? { id: existing.id } : {}),
        name: values.name.trim(), priority: values.priority,
        conditions: {
          ...(values.severities.length ? { severities: values.severities } : {}),
          ...(values.monitorKinds.length ? { monitorKinds: values.monitorKinds } : {}),
          ...(values.siteIds.length ? { siteIds: values.siteIds } : {}),
        },
        channelIds: values.channelIds, escalationPolicyId: values.escalationPolicyId, enabled: values.enabled,
        ...(!existing && isPartnerScope ? { ownerScope: values.ownerScope } : {}),
      }, { onUnauthorized }), t('notificationChannelsPage.failedToSaveRoutingRule'));
    }
    return Promise.resolve();
  };

  const openDefaultEditor = () => {
    if (orgView) {
      setDrawer({ kind: 'default', ownerScope: 'organization', row: orgDefault, prefillFrom: orgDefault ? null : partnerDefault });
    } else {
      setDrawer({ kind: 'default', ownerScope: 'partner', row: partnerDefault && isEditableRoutingRule(partnerDefault) ? partnerDefault : null, prefillFrom: null });
    }
  };
  const defaultIsPartnerRowInOrgView = orgView && !orgDefault && !!partnerDefault;

  return (
    <section id="delivery-routing" className="space-y-3" data-testid="delivery-routing">
      <div className="flex flex-wrap items-center justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1 basis-40">
          <h2 className="text-lg font-semibold">{t('deliveryPage.sections.routing')}</h2>
          <p className="text-sm text-muted-foreground">{t('deliveryPage.precedence')}</p>
        </div>
        {mayWrite && <button type="button" onClick={() => setDrawer({ kind: 'rule', rule: null })} data-testid="routing-add-rule"
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 py-1 text-sm font-medium hover:bg-muted sm:whitespace-nowrap">
          <Plus className="h-3.5 w-3.5 shrink-0" /> {t('deliveryPage.routing.addRule')}
        </button>}
      </div>
      {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      {form.missing && inAddress && <LinkFailed testId="routing-link-failed" message={t('deliveryPage.routing.linkFailed')} />}
      <DeliverySearch state={search} scope={t('deliveryPage.search.rules')} testId="routing-search" />
      <ol className="space-y-2">
        {search.searching && search.shown.length === 0 && ordered.length > 0 && (
          <li><NoMatchState size="sm" object={t('deliveryPage.search.ruleObjects')} onClearFilters={() => search.setSearch('')} testId="routing-no-match" /></li>
        )}
        {search.shown.map((rule) => (
          <li key={rule.id} data-testid={`routing-row-${rule.id}`} className="flex items-center gap-3 rounded-md border bg-muted/20 px-4 py-3">
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{rule.name}</span>
                {isPartnerRail(rule) && (
                  <span title={t('deliveryPage.routing.partnerRowHint')}><ScopeBadge orgId={null} partnerId="" isSystem={false} testId="routing-rule-partner-wide-badge" /></span>
                )}
                {!rule.enabled && <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{t('notificationChannelsPage.disabled')}</span>}
                {rule.channelIds.length === 0
                  ? <span data-testid="routing-no-channels" className="inline-flex items-center rounded-full border border-warning/30 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning">{t('deliveryPage.routing.noChannels')}</span>
                  : allDeleted(rule) && noLiveChannels}
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>{t('notificationChannelsPage.priority')} {rule.priority}</span>
                <span>{describeMatch(rule, t, siteNames)}</span>
                {rule.channelIds.length > 0
                  ? <span>{t('deliveryPage.routing.sendTo')}: {channelList(rule)}</span>
                  : <span data-testid="routing-no-channels-hint" className="text-warning">{t('deliveryPage.routing.noChannelsHint')}</span>}
                {rule.escalationPolicyId && <span>{t('deliveryPage.routing.escalateVia')}: {policyLink(rule.escalationPolicyId)}</span>}
              </div>
            </div>
            {reading && canEditRow(rule) && (
              <button type="button" onClick={() => form.open(rule.id)} data-testid="routing-row-view" aria-label={t('deliveryPage.actions.viewNamed', { name: rule.name })} className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('common:actions.view')}</button>
            )}
            {mayWrite && canEditRow(rule) && (
              <div className="flex items-center gap-1">
                <button type="button" onClick={() => form.open(rule.id)} className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted" data-testid="routing-row-edit" aria-label={t('deliveryPage.actions.editNamed', { name: rule.name })}>{t('common:actions.edit')}</button>
                <button type="button" onClick={() => setDeleting(rule)} className="rounded-md p-1 text-destructive hover:bg-muted" data-testid="routing-row-delete" aria-label={t('deliveryPage.actions.deleteNamed', { name: rule.name })}><Trash2 className="h-3.5 w-3.5" /></button>
              </div>
            )}
          </li>
        ))}
        <li data-testid="routing-row-default" className="flex flex-wrap items-center gap-3 rounded-md border border-dashed bg-card px-4 py-3">
          <div className="min-w-0 flex-1 basis-28 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{t('deliveryPage.routing.everythingElse')}</span>
              {effectiveDefault && isPartnerRail(effectiveDefault) && (
                <ScopeBadge orgId={null} partnerId="" isSystem={false} testId="routing-rule-partner-wide-badge" />
              )}
              {effectiveDefault && allDeleted(effectiveDefault) && noLiveChannels}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{t('deliveryPage.routing.matchAll')}</span>
              {/* The server does not send this rule to a person limited to some sites: no row is not "inbox only". */}
              {siteLimited && !effectiveDefault ? <span data-testid="routing-default-not-shown">{t('deliveryPage.routing.defaultNotShown')}</span> : <span>
                {t('deliveryPage.routing.sendTo')}: {effectiveDefault && effectiveDefault.channelIds.length > 0
                  ? channelList(effectiveDefault)
                  : siteLimitUnknown && !effectiveDefault ? <MissingValue reason="unknown" /> : <span>{t('deliveryPage.routing.inboxOnly')}</span>}
              </span>}
              {effectiveDefault?.escalationPolicyId && <span>{t('deliveryPage.routing.escalateVia')}: {policyLink(effectiveDefault.escalationPolicyId)}</span>}
            </div>
            {!siteLimited && <p className="mt-1 text-xs text-muted-foreground">{t('deliveryPage.routing.everythingElseHint')}</p>}
            {defaultIsPartnerRowInOrgView && !siteLimited && mayWrite && <p data-testid="routing-default-customize-hint" className="mt-1 text-xs text-muted-foreground">{t('deliveryPage.routing.customizeForOrgHint')}</p>}
          </div>
          {reading && !siteLimited && effectiveDefault && canEditRow(effectiveDefault) && (
            <button type="button" onClick={openDefaultEditor} data-testid="routing-default-view" aria-label={t('deliveryPage.actions.viewNamed', { name: t('deliveryPage.routing.everythingElse') })} className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('common:actions.view')}</button>
          )}
          {mayWrite && !siteLimited && <div className="flex items-center gap-1">
            {defaultIsPartnerRowInOrgView ? (
              <button type="button" onClick={openDefaultEditor} data-testid="routing-default-customize" className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('deliveryPage.routing.customizeForOrg')}</button>
            ) : (orgView || isPartnerScope) && (
              <button type="button" onClick={openDefaultEditor} data-testid="routing-default-edit" aria-label={t('deliveryPage.actions.editNamed', { name: t('deliveryPage.routing.everythingElse') })} className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('common:actions.edit')}</button>
            )}
            {orgView && orgDefault && canEditRow(orgDefault) && (
              <button type="button" onClick={() => setDeleting(orgDefault)} data-testid="routing-default-use-partner" className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('deliveryPage.routing.usePartnerDefault')}</button>
            )}
          </div>}
        </li>
      </ol>

      {drawerOpen && (
        <RoutingRuleDrawer
          key={`${reading ? 'view' : 'edit'}-${drawer.kind === 'rule' ? (drawer.rule?.id ?? 'new') : `default-${drawer.ownerScope}`}`}
          open readOnly={reading} mode={drawer.kind}
          rule={drawer.kind === 'rule' ? drawer.rule : drawer.row}
          initialChannelIds={drawer.kind === 'default' ? drawer.prefillFrom?.channelIds ?? [] : undefined}
          initialEscalationPolicyId={drawer.kind === 'default' ? drawer.prefillFrom?.escalationPolicyId ?? null : undefined}
          ownerScope={drawer.kind === 'default' ? drawer.ownerScope : drawer.rule ? (isPartnerRail(drawer.rule) ? 'partner' : 'organization') : defaultOwnerScope}
          showOwnerScope={isPartnerScope}
          needsSite={siteLimited && mayWrite}
          orgId={currentOrgId}
          channels={channels} policies={policies} saving={saving}
          unlisted={(id) => (drawerRule && isDeleted(drawerRule, id) ? 'deleted' : unlistedName(id))}
          onSave={saveFromDrawer} onCancel={requestClose} onDirtyChange={handleDirtyChange}
        />
      )}
      <DiscardQuestion
        title={t('deliveryPage.routing.discardTitle')} testId="routing-discard" unsaved={drawer.kind !== 'closed' && dirty}
        open={askingDiscard || form.left} onDiscard={closeDrawer}
        onStay={() => { setAskingDiscard(false); if (form.left) form.stay(); }}
      />
      <ConfirmDialog
        confirmTestId="routing-delete-confirm" dialogTestId="routing-delete-dialog"
        open={mayWrite && deleting !== null && !(siteLimited && deleting.isDefault)} onClose={() => setDeleting(null)} isLoading={saving} variant="destructive"
        title={deleting?.isDefault ? t('deliveryPage.routing.usePartnerDefault') : t('common:actions.delete')}
        confirmLabel={deleting?.isDefault ? t('deliveryPage.routing.usePartnerDefault') : undefined}
        message={deleting?.isDefault
          ? partnerDefault
            ? `${t('deliveryPage.routing.usePartnerDefaultConfirm')} ${t('deliveryPage.routing.sendTo')}: ${partnerDefault.channelIds.length ? channelNames(partnerDefault).join(', ') : t('deliveryPage.routing.inboxOnly')}${partnerDefault.escalationPolicyId ? `. ${t('deliveryPage.routing.escalateVia')}: ${policyName(partnerDefault.escalationPolicyId)}` : ''}`
            : t('deliveryPage.routing.usePartnerDefaultInboxConfirm')
          : t('deliveryPage.routing.deleteConfirm', { name: deleting?.name ?? '' })}
        onConfirm={() => {
          if (!deleting) return;
          void run(
            () => runRoutingRuleDelete(deleting.id, { onUnauthorized }),
            t('notificationChannelsPage.failedToDeleteRoutingRule')
          );
        }}
      />
    </section>
  );
}

type SiteNames = { sites: ReadonlyMap<string, string> | null; failed: boolean };

/** The names of the organization's sites, read only when a rule needs them. */
function useSiteNames(orgId: string | null, wanted: boolean): SiteNames {
  const [read, setRead] = useState<SiteNames & { orgId: string | null }>({ orgId: null, sites: null, failed: false });
  useEffect(() => {
    if (!orgId || !wanted) return undefined;
    let active = true;
    fetchAllSites<{ id: string; name: string }>(`/orgs/sites?organizationId=${encodeURIComponent(orgId)}`)
      .then((rows) => { if (active) setRead({ orgId, sites: new Map(rows.map((site) => [site.id, site.name])), failed: false }); })
      .catch(() => { if (active) setRead({ orgId, sites: null, failed: true }); });
    return () => { active = false; };
  }, [orgId, wanted]);
  return read.orgId === orgId ? read : { sites: null, failed: false };
}

/** The name of a channel or a policy; a link when its form can be opened on this page. */
function RecordName({ hashKey, id, name, opens }: { hashKey: 'channel' | 'escalation'; id: string; name: string; opens: boolean }) {
  return opens ? <a {...deliveryRecordLink(hashKey, id)} className={ENTITY_LINK_CLASS}>{name}</a> : <>{name}</>;
}

/** What a rule matches by, one text per kind of condition. Its sites are not among them: they are drawn as links. */
function matchTexts({ conditions: { severities, monitorKinds, siteIds } }: RoutingRule, t: (k: string, o?: Record<string, unknown>) => string): string[] {
  const texts: string[] = [];
  if (severities?.length) texts.push(`${t('deliveryPage.routing.severities')}: ${severities.map((s) => t(/* i18n-dynamic */ `notificationChannelsPage.severity.${s}`)).join(', ')}`);
  if (monitorKinds?.length) texts.push(`${t('deliveryPage.routing.monitorKinds')}: ${monitorKinds.map((k) => t(/* i18n-dynamic */ `monitoring:kinds.${k}`)).join(', ')}`);
  return texts.length > 0 || siteIds?.length ? texts : [t('deliveryPage.routing.matchAll')];
}

function describeMatch(rule: RoutingRule, t: (k: string, o?: Record<string, unknown>) => string, { sites, failed }: SiteNames): ReactNode {
  const parts: ReactNode[] = matchTexts(rule, t);
  const { siteIds } = rule.conditions;
  if (siteIds?.length) {
    const named = siteIds.filter((id) => sites?.has(id));
    const unknown = siteIds.length - named.length;
    parts.push(<>{t('deliveryPage.routing.sites')}: {sites
      ? <>
        {named.map((id, i) => <Fragment key={id}>{i > 0 && ', '}<EntityLink kind="site" id={id} name={sites.get(id) ?? ''} tone="muted" /></Fragment>)}
        {unknown > 0 && <>{named.length > 0 && ', '}{t('deliveryPage.routing.sitesUnknown', { total: unknown })}</>}
      </>
      : failed ? t('deliveryPage.routing.siteNamesFailed', { total: siteIds.length }) : siteIds.length}</>);
  }
  return parts.map((part, i) => <Fragment key={i}>{i > 0 && ' · '}{part}</Fragment>);
}
