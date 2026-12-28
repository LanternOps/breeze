import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Drawer } from '../../shared/Drawer';
import ReadFailed from '../../shared/ReadFailed';
import { EmptyState, ReadRegion } from '../../shared/states';
import { FindingDevice, SeverityChip, StatusChip, When, type Finding } from './finding';
import type { OpenFinding } from './useEdrList';

/** What is known of one finding, with what can be done about it. */
export default function FindingDrawer<Row>({ open, onClose, describe, renderActions, atLabel, testId }: {
  open: OpenFinding<Row>;
  onClose: () => void;
  describe: (row: Row) => Finding;
  renderActions: (row: Row) => ReactNode;
  atLabel: string;
  testId: string;
}) {
  const { t } = useTranslation('security');
  const { row, current, lookup } = open;
  const finding = row ? describe(row) : null;
  const facts = finding && [
    { label: t('securityOtherEdr.table.device'), value: <FindingDevice finding={finding} /> },
    { label: atLabel, value: <When value={finding.at} /> },
    ...finding.facts.filter(({ value }) => value !== null && value !== undefined && value !== ''),
  ];
  return (
    <Drawer
      open
      onClose={onClose}
      title={<span className="wrap-break-word">{finding?.name ?? t('edrFindings.finding')}</span>}
      width="max-w-xl"
      dataTestId={testId}
      // A question about the finding opens above it.
      yieldEscapeToModalsAbove
    >
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 text-sm">
        {row && finding && facts ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <SeverityChip value={finding.severity} />
              <StatusChip value={finding.status} />
              {finding.marker}
            </div>
            {current && renderActions(row)}
            {!current && lookup.error && (
              <ReadFailed variant="warning" message={t('edrFindings.loadFailed')} onRetry={lookup.reload} testId={`${testId}-stale`} retryTestId={`${testId}-stale-retry`} />
            )}
            {!current && lookup.data && (
              <p role="status" className="rounded-md border bg-muted/40 px-3 py-2 text-muted-foreground" data-testid={`${testId}-gone`}>
                {t('edrFindings.gone')}
              </p>
            )}
            <dl className="space-y-3">
              {facts.map(({ label, value }) => (
                <div key={label}>
                  <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
                  <dd className="wrap-break-word">{value}</dd>
                </div>
              ))}
            </dl>
            {finding.texts?.map(({ label, text }) => text && (
              <section key={label}>
                <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
                <p className="whitespace-pre-wrap wrap-break-word">{text}</p>
              </section>
            ))}
          </>
        ) : (
          <ReadRegion read={lookup} label={t('edrFindings.finding')} errorTitle={t('edrFindings.loadFailed')} layout="block" testId={testId}>
            {() => <EmptyState title={t('edrFindings.notFoundTitle')} description={t('edrFindings.notFoundDescription')} testId={`${testId}-not-found`} />}
          </ReadRegion>
        )}
      </div>
    </Drawer>
  );
}
