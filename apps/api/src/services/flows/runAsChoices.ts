/**
 * Steps of a flow that name the identity a script runs as.
 *
 * The person who enables the flow makes that choice for every run of it, also
 * after the script has changed, so they need `scripts.write` on top of what
 * the step itself needs (scriptRunAsAuthority.ts). Asked when the flow is
 * enabled only: a later run, and the person who starts it, choose nothing.
 * `run_script_on_targets` is the one step whose `runAs` is used; a flow's
 * `run_script` step runs as saved.
 */
import type { FlowDocument } from '@breeze/shared';
import type { UserPermissions } from '../permissions';
import { mayChooseRunAs } from '../scriptRunAsAuthority';
import { FLEET_TOOL } from './fleetBindingSchema';

export function runAsChoiceMisses(document: FlowDocument, perms: UserPermissions): Array<{ stepId: string; permission: string }> {
  if (mayChooseRunAs(perms)) return [];
  return document.steps
    .filter((step) => step.tool === FLEET_TOOL && step.input.runAs !== undefined && step.input.runAs !== null)
    .map((step) => ({ stepId: step.id, permission: 'scripts.write' }));
}
