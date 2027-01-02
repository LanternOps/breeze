import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { deviceLabelWithHostname } from '../../lib/deviceDisplayLabel';
import type { ElevationRequest, RemediationApprovalRecord } from './types';

/**
 * What a remediation approval covers, as recorded when approval was
 * requested: the device, the script (name, language, run-as account) or
 * built-in action, the parameters and the version of each tenant variable
 * the script reads, and the value of every parameter the script receives
 * (a value from a tenant variable shows a placeholder; its version is listed). Approving covers exactly this; any later
 * change needs a new approval. Variable values are never shown (or sent).
 * When the list knows the request no longer matches what would run, it says
 * so.
 */
function displayValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export default function RemediationApprovalSummary({
  record,
  request,
  matchesCurrent = null,
  compact = false,
}: {
  record: RemediationApprovalRecord;
  /** The request the record belongs to: it carries the device's display name, which the record does not. */
  request: Pick<ElevationRequest, 'deviceId' | 'deviceDisplayName'>;
  /** false when the request no longer matches what would run (known when the list was loaded). */
  matchesCurrent?: boolean | null;
  compact?: boolean;
}) {
  const { t } = useTranslation('security');
  const sourceLabel = (source: string): string => {
    switch (source) {
      case 'runtime': return t('pamRemediationApproval.sourceRuntime', { defaultValue: 'suggestion' });
      case 'tenantVariable': return t('pamRemediationApproval.sourceTenantVariable', { defaultValue: 'tenant variable' });
      case 'deviceCustomField': return t('pamRemediationApproval.sourceDeviceCustomField', { defaultValue: 'device custom field' });
      case 'builtin': return t('pamRemediationApproval.sourceBuiltin', { defaultValue: 'device fact' });
      case 'tenantSecret': return t('pamRemediationApproval.sourceTenantSecret', { defaultValue: 'secret' });
      default: return source;
    }
  };
  const isScript = record.targetType === 'script';
  const action = isScript
    ? record.scriptName ?? record.scriptId ?? '—'
    : record.builtinAction ?? '—';
  const parametersText = JSON.stringify(record.parameters ?? {}, null, 2);
  const displayName = request.deviceId === record.deviceId ? request.deviceDisplayName : null;
  const row = 'grid grid-cols-[auto_1fr] gap-x-2';

  return (
    <div
      className="mt-1 space-y-0.5 text-xs text-muted-foreground"
      data-testid="pam-remediation-approval"
    >
      {matchesCurrent === false && (
        <p
          className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-1 text-amber-700 dark:text-amber-400"
          data-testid="pam-remediation-approval-stale"
          role="status"
        >
          {t('pamRemediationApproval.stale', {
            defaultValue: 'This request no longer matches the suggestion, its script or a value it reads. Approving it will not let it run; ask for a new request.',
          })}
        </p>
      )}
      <div className={row}>
        <span>{t('pamRemediationApproval.device', { defaultValue: 'Device' })}</span>
        <span className="truncate text-foreground">{deviceLabelWithHostname(displayName, record.deviceHostname, record.deviceId)}</span>
      </div>
      <div className={row}>
        <span>
          {isScript
            ? t('pamRemediationApproval.script', { defaultValue: 'Script' })
            : t('pamRemediationApproval.action', { defaultValue: 'Action' })}
        </span>
        <span className="truncate text-foreground">
          {action}
          {isScript && record.scriptLanguage ? ` (${record.scriptLanguage})` : ''}
        </span>
      </div>
      {isScript && record.runAs && (
        <div className={row}>
          <span>{t('pamRemediationApproval.runAs', { defaultValue: 'Runs as' })}</span>
          <span className="text-foreground">{record.runAs}</span>
        </div>
      )}
      <div>
        <span>{t('pamRemediationApproval.parameters', { defaultValue: 'Parameters' })}</span>
        <pre
          className={`mt-0.5 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted/50 px-1.5 py-1 font-mono text-[11px] text-foreground ${compact ? 'max-h-24' : 'max-h-48'}`}
          data-testid="pam-remediation-approval-parameters"
        >
          {parametersText}
        </pre>
      </div>
      {isScript && (record.parameterValues?.length ?? 0) > 0 && (
        <div data-testid="pam-remediation-approval-values">
          <span>{t('pamRemediationApproval.values', { defaultValue: 'Values the script receives' })}</span>
          <ul className="mt-0.5 space-y-0.5 font-mono text-[11px]">
            {record.parameterValues!.map((parameter) => (
              <li key={parameter.name} className="break-all">
                <span className="text-foreground">{parameter.name}</span>
                {' = '}
                <span className="text-foreground">
                  {!parameter.withheld
                    ? displayValue(parameter.value)
                    : parameter.source === 'tenantSecret'
                      ? t('pamRemediationApproval.secretHidden', { defaultValue: 'hidden (secret)' })
                      : t('pamRemediationApproval.variableWithheld', { defaultValue: 'set by its tenant variable' })}
                </span>
                {' ('}
                {sourceLabel(parameter.source)}
                {')'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {isScript && record.variables.length > 0 && (
        <div data-testid="pam-remediation-approval-variables">
          <span>{t('pamRemediationApproval.variables', { defaultValue: 'Variables (version)' })}</span>{' '}
          <span className="text-foreground">
            {record.variables
              .map((variable) =>
                variable.state === 'present' && variable.version != null
                  ? `${variable.key} v${variable.version}`
                  : `${variable.key} (${t('pamRemediationApproval.variableNotSet', { defaultValue: 'not set' })})`,
              )
              .join(', ')}
          </span>
        </div>
      )}
      {!compact && (
        <p className="pt-0.5">
          {t('pamRemediationApproval.coverage', {
            defaultValue: 'Approving covers exactly this. Any later change needs a new approval.',
          })}
        </p>
      )}
    </div>
  );
}
