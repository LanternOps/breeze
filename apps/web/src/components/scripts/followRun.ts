import { navigateTo } from '@/lib/navigation';
import { deviceScriptsHref, scriptExecutionsHref } from '@/lib/deviceScriptsLink';
import { isGroupTarget, type ScriptExecuteResult, type ScriptRunTarget } from '@/lib/scriptExecute';

/**
 * Where a person goes after a run was started (#4886). A single-device run goes
 * to the Scripts tab of that device, with the new execution highlighted; a run
 * on several has no single "the" device, so it goes to the runs of the script.
 *
 * The run dialog stays while it has something to read: warnings (e.g. a refused
 * group), or why a part of the devices was refused. `leaving` is called when it goes.
 */
export function followRun(scriptId: string, target: ScriptRunTarget, result: ScriptExecuteResult, leaving?: () => void): void {
  const admitted = result.targets.filter((entry) => entry.admission === 'admitted');
  if (admitted.length === 0 || admitted.length !== result.targets.length || (result.warnings?.length ?? 0) > 0) return;
  leaving?.();
  void navigateTo(!isGroupTarget(target) && target.length === 1
    ? deviceScriptsHref(target[0]!, admitted[0]?.executionId)
    : scriptExecutionsHref(scriptId));
}
