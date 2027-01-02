import '@/lib/i18n';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgScope } from '../../hooks/useOrgScope';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { useOrgStore } from '../../stores/orgStore';
import { ConfirmDialog } from '../shared/ConfirmDialog';

/** `s1Quarantine` is SentinelOne's own; `quarantine`, `remove` and `restore` are carried out by the Breeze agent. */
export type ThreatActionKind = 'kill' | 's1Quarantine' | 'rollback' | 'quarantine' | 'remove' | 'restore';

export interface ThreatTarget {
  id: string;
  threatName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  deviceDisplayName?: string | null;
  orgId?: string | null;
  /** Two files on one device can match the same rule: only the path tells them apart. */
  filePath?: string | null;
}

/** What the question is about. The caller acts on exactly these targets, whatever changes on the page meanwhile. */
export interface ThreatActionRequest {
  action: ThreatActionKind;
  targets: ThreatTarget[];
  /** With `quarantine`: how many of the targets SentinelOne acts on, the rest being for the Breeze agent. Absent for none. */
  s1Count?: number;
  /** How many threats were selected, where some of them cannot take the action. */
  selected?: number;
}

const NAMES_SHOWN = 5;

export function threatActionLabel(t: TFunction<'security'>, action: ThreatActionKind): string {
  switch (action) {
    case 'kill':
      return t('threatActionDialog.kill.label');
    case 'rollback':
      return t('threatActionDialog.rollback.label');
    case 'remove':
      return t('threatActionDialog.remove.label');
    case 'restore':
      return t('threatActionDialog.restore.label');
    case 's1Quarantine':
    case 'quarantine':
      return t('threatActionDialog.quarantine.label');
  }
}

/** Asks before a threat action: how many, which threats, on which devices, and what happens. */
export function ThreatActionDialog({
  request,
  onClose,
  onConfirm,
}: {
  request: ThreatActionRequest;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation('security');
  const allOrganizations = useOrgScope().scope === 'all';
  const organizations = useOrgStore((state) => state.organizations);
  const { t: tActions } = useTranslation('threatActions');
  const { action, targets, s1Count = 0, selected } = request;
  const count = targets.length;

  const deviceOf = (target: ThreatTarget) =>
    deviceDisplayLabel(target.deviceDisplayName, target.deviceName, target.deviceId ?? t('threatActionDialog.unknownDevice'));
  const lineOf = (target: ThreatTarget) => {
    const names = { threat: target.threatName ?? t('threatActionDialog.unknownThreat'), device: deviceOf(target) };
    const organization = allOrganizations && organizations.find((org) => org.id === target.orgId)?.name;
    return organization
      ? t('threatActionDialog.targetInOrganization', { ...names, organization })
      : t('threatActionDialog.target', names);
  };
  const text = (): { title: string; message: ReactNode } => {
    const device = targets[0] ? deviceOf(targets[0]) : '';
    if (count > 1) {
      switch (action) {
        case 'kill':
          return { title: tActions('question.kill.titleMany', { count }), message: tActions('question.kill.messageMany') };
        case 'rollback':
          return { title: tActions('question.rollback.titleMany', { count }), message: tActions('question.rollback.messageMany') };
        case 'restore':
          return { title: tActions('question.restore.titleMany', { count }), message: tActions('question.restore.messageMany') };
        case 's1Quarantine':
          return { title: t('threatActionDialog.quarantine.titleMany', { count }), message: t('edrFindings.quarantineMessage') };
        case 'quarantine':
          // Two products, each in its own way.
          if (s1Count > 0) {
            return {
              title: t('threatActionDialog.quarantine.titleMany', { count }),
              message: [
                tActions('question.quarantine.byBreeze', { count: count - s1Count }),
                tActions('question.quarantine.byS1', { count: s1Count }),
                tActions('question.quarantine.effect'),
              ].map((line) => <span key={line} className="block">{line}</span>),
            };
          }
      }
    }
    switch (action) {
      case 'kill':
        return { title: t('threatActionDialog.kill.title', { device }), message: t('threatActionDialog.kill.message') };
      case 'rollback':
        return { title: t('threatActionDialog.rollback.title', { device }), message: t('threatActionDialog.rollback.message') };
      case 's1Quarantine':
        return { title: t('threatActionDialog.quarantine.title', { device }), message: t('threatActionDialog.s1Quarantine.message') };
      case 'restore':
        return { title: t('threatActionDialog.restore.title', { device }), message: t('threatActionDialog.restore.message') };
      case 'quarantine':
        return {
          title: count === 1 ? t('threatActionDialog.quarantine.title', { device }) : t('threatActionDialog.quarantine.titleMany', { count }),
          message: t('threatActionDialog.quarantine.message', { count }),
        };
      case 'remove':
        return {
          title: count === 1 ? t('threatActionDialog.remove.title', { device }) : t('threatActionDialog.remove.titleMany', { count }),
          message: t('threatActionDialog.remove.message', { count }),
        };
    }
  };
  const devices = new Set(targets.map((target) => target.deviceId ?? `threat:${target.id}`)).size;

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      {...text()}
      confirmLabel={threatActionLabel(t, action)}
      confirmTestId="threat-action-confirm"
      dialogTestId="threat-action-dialog"
    >
      <ul className="space-y-1 text-sm">
        {targets.slice(0, NAMES_SHOWN).map((target) => (
          <li key={target.id} className="wrap-anywhere">
            {lineOf(target)}
            {target.filePath && <span className="block break-all text-xs text-muted-foreground">{target.filePath}</span>}
          </li>
        ))}
        {count > NAMES_SHOWN && (
          <li className="text-muted-foreground">{t('threatActionDialog.more', { count: count - NAMES_SHOWN })}</li>
        )}
      </ul>
      {count > 1 && (
        <p className="mt-2 text-sm text-muted-foreground">{t('threatActionDialog.devices', { count: devices })}</p>
      )}
      {selected !== undefined && selected > count && (
        <p className="mt-2 text-sm text-muted-foreground">{tActions('question.leftOut', { count, selected })}</p>
      )}
    </ConfirmDialog>
  );
}
