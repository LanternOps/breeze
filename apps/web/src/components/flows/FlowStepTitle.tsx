import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowDocumentV1 } from '@breeze/shared';
import { isBuiltinDisplayTool, SCRIPT_TOOLS, type FlowStepNames } from './useFlowStepNames';

/**
 * What a step does, as the lead of its row in a pre-approval list: its number in the flow and the script it
 * runs, or its kind for any other step and for a script whose name is not known. The id follows as small
 * text, because the error messages name it.
 */
export function FlowStepTitle({
  steps,
  stepId,
  tool,
  names,
  knownName,
}: {
  /** All steps of the flow, which give the number. */
  steps: FlowDocumentV1['steps'];
  stepId: string;
  tool: string;
  names: FlowStepNames;
  /** The script's name when the caller has it without a lookup. */
  knownName?: string;
}) {
  const { t } = useTranslation('flows');
  const index = steps.findIndex((s) => s.id === stepId);
  const scriptId = SCRIPT_TOOLS.has(tool) ? steps[index]?.input?.scriptId : undefined;
  const scriptName = (knownName ?? (typeof scriptId === 'string' ? names.scripts.get(scriptId) : undefined))?.trim();
  const kind = isBuiltinDisplayTool(tool)
    ? t(/* i18n-dynamic */ `step.builtin.${tool}`)
    : tool === 'run_script' ? t('flowEditor.form.actions.runScript') : tool;
  const what = scriptName || kind;
  return (
    <>
      <span className="font-medium" data-testid={`flow-step-title-${stepId}`}>
        {index < 0 ? what : t('step.numbered', { n: index + 1, what })}
      </span>{' '}
      <span className="font-mono text-xs text-muted-foreground">{stepId}</span>
    </>
  );
}
