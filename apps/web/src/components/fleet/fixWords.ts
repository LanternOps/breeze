import type { TFunction } from 'i18next';
import type { FleetFindingRun } from '@/services/fleetFindings';

/** What a run does on its devices, in the words of the dialog that started it. A fix that this page does not know keeps its name. */
export function fixWords(t: TFunction<'common'>, run: Pick<FleetFindingRun, 'actionKind' | 'commandType'>): string {
  const fix = run.commandType ?? run.actionKind;
  switch (fix) {
    case 'script': return t('longTail.fleet.FixPicker.actions.script');
    case 'restart_service': return t('longTail.fleet.FixPicker.actions.restartService');
    case 'reboot': return t('longTail.fleet.FixPicker.actions.reboot');
    default: return fix;
  }
}
