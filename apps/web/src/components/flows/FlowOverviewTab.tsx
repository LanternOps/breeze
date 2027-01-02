import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '../../lib/i18n/format';
import type { FlowRecord } from './flowRecordHeader';
import { FlowIssuesPanel } from './FlowIssuesPanel';
import { FlowStepList } from './FlowStepList';
import { FlowUsageMeter } from './FlowUsageMeter';
import { TriggerSummaries } from './TriggerSummary';

/** The Overview tab of the flow record: usage, triggers, inputs, validation issues and steps. */
export function FlowOverviewTab({ flow }: { flow: FlowRecord }) {
  const { t } = useTranslation('flows');
  const { definition, validation } = flow;
  return (
    <div className="space-y-6">
      {flow.usage && <FlowUsageMeter usage={flow.usage} orgId={flow.orgId} />}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">{t('detail.trigger')}</h2>
        <p className="font-mono text-sm" data-testid="flow-trigger">
          <TriggerSummaries definition={definition} />
        </p>
        {definition.version === 2 && (definition.quietPeriodMinutes ?? 0) > 0 && (
          <p className="text-sm text-muted-foreground" data-testid="flow-quiet-period">
            {t('detail.quietPeriod', {
              duration: formatNumber(definition.quietPeriodMinutes, { style: 'unit', unit: 'minute', unitDisplay: 'long' }),
            })}
          </p>
        )}
      </section>

      {definition.inputs.length > 0 && (
        <section className="space-y-2" data-testid="flow-inputs">
          <h2 className="text-sm font-semibold">{t('detail.inputs')}</h2>
          <table className="w-full text-sm">
            <tbody>
              {definition.inputs.map((input) => (
                <tr key={input.name} className="border-t">
                  <td className="p-2 font-mono">{input.name}</td>
                  <td className="p-2 text-muted-foreground">{t(/* i18n-dynamic */ `detail.inputType.${input.type}`, { defaultValue: input.type })}</td>
                  <td className="p-2 text-muted-foreground">{input.description ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <FlowIssuesPanel issues={validation.issues} />

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">{t('detail.steps')}</h2>
        <FlowStepList steps={definition.steps} summaries={validation.steps} preApprovedStepIds={flow.preApprovedStepIds ?? []} />
      </section>
    </div>
  );
}
