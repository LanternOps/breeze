import { autopayReasonKey } from './autopayReason';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, handleActionError } from '../../lib/runAction';
import { isUnknownOutcome } from '../../lib/unknownOutcome';
import { useOrgScope } from '@/hooks/useOrgScope';
import { readAutopay, AutopayNotEnabledError, mutateAutopay, methodLabel, skippedAutopayReason, type AutopayRow } from './autopayClient';
import { autopayButton } from './autopayUi';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { PageHeader } from '../shared/PageHeader';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import { EntityLink } from '@/components/shared/EntityLink';
import { formatMoney } from './invoiceTypes';
import { useListScope } from './shared/useListScope';
type Variant = 'row' | 'card';
interface Sent { requested: string[]; skipped: { orgId: string; reason: string }[] }
/** A 2xx that is not the answer (`requireSent` threw) says as little as none. */
const isUnknownOrMalformed = (status: number, code: string | undefined, body?: unknown): boolean =>
  isUnknownOutcome(status, code, body) || (status >= 200 && status < 300 && !code);
function requireSent(data: unknown): Sent {
  const sent = data as Partial<Sent> | null;
  if (!Array.isArray(sent?.requested) || !Array.isArray(sent.skipped)) throw new Error('malformed autopay answer');
  return sent as Sent;
}
export default function AutopayListPage() {
  const { t } = useTranslation('billing');
  // A list per organization in view: with another one the rows, ticks, questions and late answers of the former are gone.
  const scope = useListScope();
  const { orgId } = useOrgScope();
  return <StateRegion label={t('autopay.title')}><AutopayList key={scope} orgInView={orgId} /></StateRegion>;
}
function AutopayList({ orgInView }: { orgInView: string | null }) {
  const { t } = useTranslation('billing');
  const [rows, setRows] = useState<AutopayRow[]>([]); const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false); const [notEnabled, setNotEnabled] = useState(false); const [selected, setSelected] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState(false); const [busy, setBusy] = useState(false);
  // Names are kept with the result: the list read afterwards may be old, or no longer hold a skipped organization.
  const [result, setResult] = useState<{ requested: number; skipped: { orgId: string; name: string; reason: string }[] } | null>(null);
  // The organizations the question names, and the button it was opened with; exactly these are asked.
  const [confirming, setConfirming] = useState<{ rows: AutopayRow[]; label: string } | null>(null);
  const [retrying, setRetrying] = useState(false);
  // A send without an answer: whom it was for, and whether the list was read since. Until then nothing can be sent.
  const [unanswered, setUnanswered] = useState<{ names: string } | null>(null); const [unsure, setUnsure] = useState(false);
  // Once the list was read, a failed later read only makes it old; it never takes the page away.
  const listed = useRef(false); const [stale, setStale] = useState(false);
  // Only the read that started last counts, and none from before a send does: its
  // rows would offer organizations that were asked in the meantime.
  const lastRead = useRef(0);
  const load = useCallback(async () => {
    const read = ++lastRead.current;
    try { const response = await readAutopay<{ data: AutopayRow[] }>('/billing/autopay'); 
      if (read !== lastRead.current) return;
      if (!Array.isArray(response?.data)) throw new Error('malformed autopay list');
      // A server that does not know the filter answers with every organization.
      listed.current = true; setRows(orgInView ? response.data.filter(row => row.orgId === orgInView) : response.data); setUnsure(false); setError(false); setStale(false); setNotEnabled(false); }
    catch (e) { if (read !== lastRead.current) return; if (e instanceof AutopayNotEnabledError) { setNotEnabled(true); setError(false); } else if (listed.current) setStale(true); else setError(true); } finally { if (read === lastRead.current) setLoading(false); }
  }, [orgInView]);
  useEffect(() => { void load(); }, [load]);
  async function retry() { setRetrying(true); try { await load(); } finally { setRetrying(false); } }
  async function send(ids: string[], names: string) {
    if (busy || unsure || !ids.length) return; setBusy(true); setUnanswered(null);
    try {
      const sent = await mutateAutopay<Sent>('/billing/autopay/requests', { orgIds: ids }, 'POST', undefined, isUnknownOrMalformed, requireSent);
      lastRead.current += 1;
      setResult({ requested: sent.requested.length, skipped: sent.skipped.map(item => ({ ...item, name: rows.find(row => row.orgId === item.orgId)?.orgName ?? item.orgId })) });
      // Known without the reload: these are asked. Should the list stay old, "Send
      // now" must not offer them again, as a second request ends the first link.
      const asked = new Set(sent.requested);
      setRows(current => current.map(row => asked.has(row.orgId) ? { ...row, status: 'requested', requestNoticeStatus: null } : row));
      setSelected([]); await load();
    }
    catch (e) {
      if (e instanceof ActionError && isUnknownOrMalformed(e.status, e.code, e.body)) {
        // It may have gone out: a second request would end the link of the first. The list says what is so.
        lastRead.current += 1; setUnsure(true); setUnanswered({ names }); setResult(null); setSelected([]); await load();
      } else handleActionError(e, t('autopay.error'));
    } finally { setBusy(false); }
  }
  if (loading) return <LoadingState layout="rows" columns={6} label={t('autopay.loading')} testId="autopay-list-loading" />;
  if (notEnabled) return <div data-testid="autopay-not-enabled" className="space-y-2">
    <PageHeader title={t('autopay.title')} headingTestId="autopay-heading" />
    <p className="text-sm font-medium">{t('autopay.notEnabled.title')}</p>
    <p className="text-sm text-muted-foreground">{t('autopay.notEnabled.hint')}</p></div>;
  if (error) return <ErrorState testId="autopay-list-error" title={t('autopay.listUnread')} onRetry={() => void retry()} busy={retrying} />;
  const sendOff = busy || unsure;
  const unasked = rows.filter(row => row.status === 'not_requested');
  // Desktop row and phone card render the same facts and actions; card test ids carry "autopay-card-".
  const id = (variant: Variant, base: string) => variant === 'card' ? base.replace(/^autopay-/, 'autopay-card-') : base;
  const deliveryFailed = (row: AutopayRow) => row.requestNoticeStatus === 'failed' || row.requestNoticeStatus === 'handler_failed';
  // A new request ends the link of the one before it (requestAutopay revokes the enrollment's links).
  const linkOut = (row: AutopayRow) => row.status === 'requested' || row.enrollment?.status === 'requested';
  const paysAlready = (row: AutopayRow) => row.enrollment?.status === 'active';
  const renderSelect = (row: AutopayRow, variant: Variant) => <input type="checkbox" aria-label={t('autopay.selectClient', { name: row.orgName })}
    data-testid={id(variant, `autopay-select-${row.orgId}`)} className="h-4 w-4"
    checked={selected.includes(row.orgId)} disabled={sendOff || paysAlready(row)}
    title={paysAlready(row) ? t('autopay.skipAlreadyActive') : undefined}
    onChange={e => setSelected(current => e.target.checked ? [...current, row.orgId] : current.filter(orgId => orgId !== row.orgId))} />;
  const renderClient = (row: AutopayRow, variant: Variant) => <span data-testid={id(variant, `autopay-client-${row.orgId}`)}>
    <EntityLink kind="org" id={row.orgId} name={row.orgName} hash="billing" className="font-medium" /></span>;
  const renderStatus = (row: AutopayRow, variant: Variant) => <>
    <span>{t(/* i18n-dynamic */ `autopay.status.${row.status}`)}</span>
    {deliveryFailed(row) && <p role="alert" data-testid={id(variant, `autopay-delivery-${row.orgId}`)} className="mt-1 text-amber-800 dark:text-amber-200">{t('autopay.requestDeliveryFailed')}</p>}
  </>;
  const renderResend = (row: AutopayRow, variant: Variant) => deliveryFailed(row) &&
    <button type="button" data-testid={id(variant, `autopay-resend-${row.orgId}`)} className={autopayButton.secondary} disabled={sendOff} onClick={() => setConfirming({ rows: [row], label: t('autopay.resend') })}>{t('autopay.resend')}</button>;
  const renderLastCharge = ({ lastCharge }: AutopayRow) => !lastCharge ? t('autopay.noCharge') : <>
    <span className="block">{t(/* i18n-dynamic */ `autopay.attemptStates.${lastCharge.state}`, { defaultValue: lastCharge.state })}</span>
    <span className="flex flex-wrap items-center gap-x-2"><span className="tabular-nums">{formatMoney(lastCharge.principalAmount, lastCharge.currency)}</span>
      {lastCharge.invoice && <EntityLink kind="invoice" id={lastCharge.invoice.id} name={lastCharge.invoice.number ?? t('contracts.contractDetail.billingHistory.viewInvoice')} />}</span>
  </>;
  const needsAttention = (row: AutopayRow) => (row.status === 'needs_attention' && !!row.enrollment?.needsAttentionReason) || (row.awaitingNotice?.count ?? 0) > 0;
  // FP-19: a needs-attention client says why here too, not only in the status column.
  const renderAttention = (row: AutopayRow, variant: Variant) => <>
    {row.status === 'needs_attention' && row.enrollment?.needsAttentionReason && <p data-testid={id(variant, `autopay-attention-${row.orgId}`)}>
      {t(/* i18n-dynamic */ `autopay.needsAttention.${row.enrollment.needsAttentionReason}`, { defaultValue: t('autopay.status.needs_attention') })}</p>}
    {row.awaitingNotice && row.awaitingNotice.count > 0 &&
    <a data-testid={variant === 'card' ? `autopay-card-notice-stuck-${row.orgId}` : 'autopay-notice-stuck'} href={`/billing/invoices/${row.awaitingNotice.invoiceId}`} className="text-primary hover:underline">
      <span>{t('autopay.noticeStuck')}</span>{row.awaitingNotice.reason && <>: {t(/* i18n-dynamic */ autopayReasonKey(row.awaitingNotice.reason),{nsSeparator:false})}</>}
    </a>}
  </>;
  const nothingSelected = selected.length === 0;
  const th = 'px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground';
  return <div data-testid="autopay-list" className="space-y-4">
    <PageHeader title={t('autopay.title')} headingTestId="autopay-heading"
      actions={<>
        {nothingSelected && <span id="autopay-bulk-send-why" className="text-xs text-muted-foreground">{t('autopay.selectFirst')}</span>}
        <button type="button" data-testid="autopay-bulk-send" className={autopayButton.primary} disabled={sendOff || nothingSelected}
          aria-describedby={nothingSelected ? 'autopay-bulk-send-why' : undefined} onClick={() => setConfirming({ rows: rows.filter(row => selected.includes(row.orgId)), label: t('autopay.request') })}>{t('autopay.request')}</button></>} />
    {!dismissed && unasked.length > 0 && <aside data-testid="autopay-unasked" className="flex flex-col gap-3 rounded-lg border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-sm">{t('autopay.unasked', { count: unasked.length })}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-testid="autopay-send-now" className={autopayButton.primary} disabled={sendOff} onClick={() => setConfirming({ rows: unasked, label: t('autopay.sendNow') })}>{t('autopay.sendNow')}</button>
        <button type="button" data-testid="autopay-dismiss" className={autopayButton.secondary} onClick={() => setDismissed(true)}>{t('autopay.dismiss')}</button>
      </div></aside>}
    {result && <section data-testid="autopay-bulk-result" role={result.skipped.length?'alert':'status'} className={`space-y-1 text-sm ${result.skipped.length?'text-amber-800 dark:text-amber-200':''}`}><p>{t('autopay.requestedCount', { count: result.requested })}</p>
      {result.skipped.map(item => <p key={item.orgId}>{item.name}: {skippedAutopayReason(item.reason)}</p>)}</section>}
    {unanswered && <p role="alert" data-testid="autopay-send-unknown" className="text-sm text-amber-800 dark:text-amber-200">{t('autopay.sendUnknown', { names: unanswered.names })}</p>}
    {stale && <ReadFailed variant="warning" testId="autopay-list-stale" message={t('autopay.listStale')} onRetry={() => retry()} retrying={retrying} />}
    <ConfirmDialog open={confirming !== null} onClose={() => setConfirming(null)}
      onConfirm={() => { const asked = confirming?.rows ?? []; setConfirming(null); void send(asked.map(row => row.orgId), asked.map(row => row.orgName).join(', ')); }}
      variant="warning" title={t('autopay.sendNowConfirm.title')} message={t('autopay.sendNowConfirm.message', { count: confirming?.rows.length ?? 0 })}
      confirmLabel={confirming?.label} confirmTestId="autopay-send-now-confirm" dialogTestId="autopay-send-now-dialog">
      <ul className="max-h-60 list-disc space-y-1 overflow-y-auto pl-5 text-sm" tabIndex={0} aria-label={t('autopay.client')}>{(confirming?.rows ?? []).map(row => <li key={row.orgId}>{row.orgName}
        {linkOut(row) && <span className="block text-muted-foreground">{t('autopay.sendNowConfirm.linkEnds')}</span>}</li>)}</ul>
    </ConfirmDialog>
    {rows.length === 0 ? <p data-testid="autopay-empty" className="text-sm text-muted-foreground">{t('autopay.empty')}</p> : <ResponsiveTable
      table={<table data-testid="autopay-table" className="min-w-full divide-y text-sm">
        <thead className="bg-muted/40"><tr><th className={th}>{t('autopay.select')}</th><th className={th}>{t('autopay.client')}</th><th className={th}>{t('autopay.statusLabel')}</th>
          <th className={th}>{t('autopay.method')}</th><th className={th}>{t('autopay.lastCharge')}</th><th className={th}>{t('autopay.attention')}</th></tr></thead>
        <tbody className="divide-y">{rows.map(row => <tr data-testid={`autopay-row-${row.orgId}`} key={row.orgId} className="align-top">
          <td className="px-4 py-3">{renderSelect(row, 'row')}</td>
          <td className="px-4 py-3">{renderClient(row, 'row')}</td>
          <td className="px-4 py-3">{renderStatus(row, 'row')}{deliveryFailed(row) && <div className="mt-2">{renderResend(row, 'row')}</div>}</td>
          <td className="px-4 py-3">{methodLabel(row.method)}</td>
          <td className="px-4 py-3" data-testid="autopay-last-charge">{renderLastCharge(row)}</td>
          <td className="px-4 py-3">{renderAttention(row, 'row')}</td>
        </tr>)}</tbody></table>}
      cards={rows.map(row => <DataCard key={row.orgId}><div data-testid={`autopay-card-${row.orgId}`}>
        <div className="flex items-start gap-3">{renderSelect(row, 'card')}<div className="min-w-0 break-words">{renderClient(row, 'card')}
          {/* A phone shows no tooltip, so the card says it in words. */}
          {paysAlready(row) && <p data-testid={`autopay-card-select-why-${row.orgId}`} className="text-xs text-muted-foreground">{t('autopay.skipAlreadyActive')}</p>}</div></div>
        <div className="mt-3 space-y-2 border-t pt-3">
          <CardField label={t('autopay.statusLabel')}>{renderStatus(row, 'card')}</CardField>
          <CardField label={t('autopay.method')}>{methodLabel(row.method)}</CardField>
          <CardField label={t('autopay.lastCharge')}>{renderLastCharge(row)}</CardField>
          {needsAttention(row) && <CardField label={t('autopay.attention')}>{renderAttention(row, 'card')}</CardField>}
        </div>
        {deliveryFailed(row) && <CardActions className="flex justify-end">{renderResend(row, 'card')}</CardActions>}
      </div></DataCard>)} />}
  </div>;
}
