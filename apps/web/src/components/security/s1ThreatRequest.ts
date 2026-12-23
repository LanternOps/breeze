import type { TFunction } from 'i18next';
import { runS1ThreatAction, type S1ThreatActionType } from '../../lib/edr';
import { handleActionError } from '../../lib/runAction';
import { threatActionLabel, type ThreatActionKind, type ThreatActionRequest } from './ThreatActionDialog';
import { runThreatRequest, s1RequestKey } from './threatRequests';

export const S1_ACTIONS = ['kill', 's1Quarantine', 'rollback'] as const satisfies readonly ThreatActionKind[];
export type S1ActionKind = (typeof S1_ACTIONS)[number];

/** The name of the action in the SentinelOne route. */
export const s1ActionName = (action: S1ActionKind): S1ThreatActionType =>
  action === 's1Quarantine' ? 'quarantine' : action;

/** Sends the SentinelOne action that the question asked about, says how it went, then reads again. */
export async function sendS1ThreatRequest(
  t: TFunction<'security'>,
  request: ThreatActionRequest,
  afterwards: () => Promise<void>,
): Promise<void> {
  const target = request.targets[0];
  if (!target?.orgId) return;
  const orgId = target.orgId;
  const words = { action: threatActionLabel(t, request.action) };
  const messages = {
    success: t('security:threatActionDialog.s1Requested', words),
    warning: t('security:threatActionDialog.s1RequestedWithWarning', words),
    error: t('security:threatActionDialog.s1Failed', words),
  };
  try {
    await runThreatRequest(s1RequestKey(target), () =>
      runS1ThreatAction(orgId, target.id, s1ActionName(request.action as S1ActionKind), messages),
    );
    // Outside the request: a slow read must not say that one is still being sent.
    await afterwards();
  } catch (err) {
    handleActionError(err, messages.error);
  }
}
