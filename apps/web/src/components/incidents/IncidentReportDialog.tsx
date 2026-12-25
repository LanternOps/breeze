import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { downloadBlob } from '@/lib/downloadBlob';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { Dialog } from '../shared/Dialog';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { showToast } from '../shared/Toast';
import { reportAsPlainText, reportFileName, reportText, type IncidentReport } from './incidentReport';

const BUTTON = 'rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted';

/** The report of one incident, to read, download or copy. Mounted while it is open, so that each opening reads it anew. */
export function IncidentReportDialog({ incidentId, orgId, onClose }: { incidentId: string; orgId: string | null; onClose(): void }) {
  const { t } = useTranslation('common');
  const titleId = useId();
  const read = useRead(`/incidents/${incidentId}/report`, async (path, signal) => readBody<IncidentReport>(await fetchWithAuth(path, { signal })));
  const orgName = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  const text = read.data && reportText(t, read.data, orgName);

  const copy = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      showToast({ type: 'success', message: t('longTail.incidents.IncidentDetailPage.report.copied') });
    } catch {
      // Refused by the browser, or no clipboard on this page.
      showToast({ type: 'error', message: t('longTail.incidents.IncidentDetailPage.report.copyFailed') });
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('longTail.incidents.IncidentDetailPage.report.title')}
      labelledBy={titleId}
      maxWidth="2xl"
      className="flex max-h-[90vh] flex-col p-6"
    >
      <h2 id={titleId} className="text-base font-semibold text-foreground">{t('longTail.incidents.IncidentDetailPage.report.title')}</h2>
      {/* Focusable: a long report is scrolled with the keys too. */}
      <div className="mt-4 min-h-0 flex-1 overflow-y-auto" role="region" aria-labelledby={titleId} tabIndex={0}>
        <ReadRegion
          read={read}
          label={t('longTail.incidents.IncidentDetailPage.report.title')}
          errorTitle={t('longTail.incidents.IncidentDetailPage.report.loadFailed')}
          layout="block"
          size="sm"
          testId="incident-report"
        >
          {() => text && (
            <article className="space-y-5 text-sm">
              <div>
                <h3 className="break-words font-semibold">{text.title}</h3>
                <ul className="mt-1 space-y-0.5 text-muted-foreground">{text.facts.map((fact) => <li key={fact}>{fact}</li>)}</ul>
              </div>
              {text.sections.map(({ heading, entries }) => (
                <section key={heading}>
                  <h3 className="font-semibold">{heading}</h3>
                  <div className="mt-1 space-y-2">
                    {entries.map(({ by, text: words }, i) => (
                      <div key={i}>
                        {by && <p className="text-muted-foreground">{by}</p>}
                        <p className="whitespace-pre-wrap break-words">{words}</p>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </article>
          )}
        </ReadRegion>
      </div>
      <div className="mt-6 flex flex-wrap justify-end gap-3">
        {text && (
          <>
            <button type="button" className={BUTTON} data-testid="incident-report-copy" onClick={() => void copy(reportAsPlainText(text))}>
              {t('longTail.incidents.IncidentDetailPage.report.copy')}
            </button>
            <button
              type="button"
              className={BUTTON}
              data-testid="incident-report-download"
              onClick={() => downloadBlob(new Blob([reportAsPlainText(text)], { type: 'text/plain;charset=utf-8' }), reportFileName(incidentId))}
            >
              {t('longTail.incidents.IncidentDetailPage.report.download')}
            </button>
          </>
        )}
        <button type="button" className={BUTTON} onClick={onClose}>{t('common:actions.close')}</button>
      </div>
    </Dialog>
  );
}
