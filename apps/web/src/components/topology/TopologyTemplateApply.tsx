import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { topologyTemplatePreviewSchema, topologyTemplateApplicationSchema, topologyTemplateSiteOutcomeSchema } from '@breeze/shared/validators/topologyConfiguration';
import type { TopologyTemplatePreview, TopologyTemplatePreviewRequest } from '@breeze/shared';
import { runAction, ActionError, handleActionError } from '../../lib/runAction';
import { topologyRead } from './topologyApi';
import { topologyConfigurationApi } from './topologyConfigurationApi';
import { randomUuid } from '@/lib/randomUuid';
import { formatTime } from '../../lib/dateTimeFormat';
import { useOrgStore } from '../../stores/orgStore';
// A newer server may send a state that this page does not know: it is shown as it came, not refused.
const applicationSchema = topologyTemplateApplicationSchema.extend({ state: z.string(), sites: z.array(topologyTemplateSiteOutcomeSchema.extend({ state: z.string() })).max(500) });
export default function TopologyTemplateApply({ request, canApply, recurringAvailable = false, onComplete }: { request: TopologyTemplatePreviewRequest; canApply: boolean; recurringAvailable?: boolean; onComplete: () => void }) {
  const { t } = useTranslation('topology');
  const sites = useOrgStore((state) => state.sites);
  const nameOf = (siteId: string) => sites.find((site) => site.id === siteId)?.name;
  const stateWords = (state: string) => t(/* i18n-dynamic */ `applicationStates.${state}`, { defaultValue: state });
  const unnamed = (siteId: string) => `${t('site')} ${siteId.slice(0, 8)}`;
  const [preview, setPreview] = useState<TopologyTemplatePreview>(), [operation, setOperation] = useState<z.infer<typeof applicationSchema>>(), [busy, setBusy] = useState(false), [expired, setExpired] = useState(false);
  const [applyKey, setApplyKey] = useState('');
  const requestKey = JSON.stringify(request);
  const latestRequest = useRef(requestKey); latestRequest.current = requestKey;
  useEffect(() => { setPreview(undefined); setExpired(false); }, [requestKey]);
  // Derived as well as timed: the effect below runs after paint, so without this an
  // already-expired preview renders one frame with Apply enabled.
  const previewExpired = expired || (preview !== undefined && Date.parse(preview.expiresAt) <= Date.now());
  useEffect(() => {
    if (!preview) return; const delay = Date.parse(preview.expiresAt) - Date.now();
    if (delay <= 0) { setExpired(true); return; }
    const timer = setTimeout(() => setExpired(true), delay); return () => clearTimeout(timer);
  }, [preview]);
  useEffect(() => {
    if (!operation || !['queued', 'running'].includes(operation.state)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (document.hidden) { timer = setTimeout(poll, 5000); return; }
      try {
        const next = await topologyRead(`/topology/template-applications/${operation.id}`, applicationSchema, controller.signal);
        if (!controller.signal.aborted) { setOperation(next); if (!['queued', 'running'].includes(next.state)) onComplete(); }
      } catch (cause) { if (!controller.signal.aborted) { handleActionError(cause, t('loadFailed')); timer = setTimeout(poll, 5000); } }
    };
    timer = setTimeout(poll, 2000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [operation]);
  const previewChanges = async () => {
    setBusy(true); const submittedRequest = requestKey;
    try {
      const value = await runAction({ request: () => topologyConfigurationApi.previewResponse(request), errorFallback: t('previewFailed'), successMessage: t('previewReady'), parseSuccess: (data) => topologyTemplatePreviewSchema.parse(data) });
      if (submittedRequest !== latestRequest.current) return;
      setPreview(value); setOperation(undefined); setExpired(false); setApplyKey(randomUuid());
    } catch (cause) { handleActionError(cause, t('loadFailed'));  }
    finally { setBusy(false); }
  };
  const apply = async () => {
    if (!preview || previewExpired || !canApply) return; setBusy(true);
    try {
      const result = await runAction({ request: () => topologyConfigurationApi.applyResponse(preview.token, applyKey), errorFallback: t('applyFailed'), successMessage: t('applyAccepted'), parseSuccess: (data) => applicationSchema.parse(data) });
      setOperation(result); if (!['queued', 'running'].includes(result.state)) onComplete();
    } catch (cause) { if (cause instanceof ActionError && cause.code === 'preview_expired') setExpired(true); handleActionError(cause, t('loadFailed'));  }
    finally { setBusy(false); }
  };
  return <div className="space-y-3">
    <button data-testid="topology-template-preview" className="rounded border px-3 py-2" disabled={busy || !canApply} onClick={() => void previewChanges()}>{t('previewChanges')}</button>
    {preview && <div data-testid="topology-template-diff" className="space-y-3 border-t pt-3">
      <h4 className="font-medium">{t('reviewChanges')}</h4>
      <p className="text-sm">{t('previewExpiry', { time: formatTime(preview.expiresAt) })}</p>
      {preview.sites.map((site) => <div key={site.siteId} className="text-sm"><p>{nameOf(site.siteId) ? `${t('site')}: ${nameOf(site.siteId)}` : unnamed(site.siteId)} · {t('revision')}: {site.expectedBindingRevision}</p><ul className="list-inside list-disc">{site.effects.map((effect, index) => <li key={index}>{effect.field}: {effect.action} · {effect.capability}{effect.reason ? ` · ${effect.reason}` : ''}</li>)}</ul>{site.errors.map((error, index) => <p role="alert" className="text-destructive" key={index}>{error.code}{error.field ? `: ${error.field}` : ''}</p>)}</div>)}
      {previewExpired && <p role="alert">{t('previewExpired')}</p>}
      <button data-testid="topology-template-apply" className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" disabled={busy || previewExpired || !canApply || preview.sites.some((site) => site.errors.length > 0) || !!operation} onClick={() => void apply()}>{t('applyReviewed')}</button>
    </div>}
    {operation && <div data-testid="topology-template-status" role="status"><p>{stateWords(operation.state)}</p>{operation.sites.map((site) => <p key={site.siteId}>{nameOf(site.siteId) || unnamed(site.siteId)}: {stateWords(site.state)}{site.code ? ` · ${site.code}` : ''}</p>)}</div>}
    <p data-testid="topology-recurring-capability" className="text-sm text-muted-foreground">{recurringAvailable ? t('recurringAvailable') : t('recurringUnavailable')}</p>
    {!recurringAvailable && <button data-testid="topology-enable-recurring" disabled className="rounded border px-3 py-2 opacity-50">{t('enableRecurring')}</button>}
  </div>;
}
