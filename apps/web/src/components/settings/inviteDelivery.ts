import type { TFunction } from 'i18next';
import { showToast } from '../shared/Toast';

/** The delivery fields of an invite or a resent invite. */
export type InviteDelivery = { inviteEmailSent?: boolean; inviteUrl?: string } | null;

/**
 * Says how an invite reached the person. When no email went out, the toast
 * holds the link to pass on and stays until it is dismissed (#9603).
 * `t` can read the `settings` namespace.
 */
export function showInviteDelivery(t: TFunction, kind: 'invite' | 'resend', email: string, delivery: InviteDelivery): void {
  if (delivery?.inviteEmailSent !== false) {
    const message = kind === 'invite' ? t('settings:usersPage.toasts.inviteSent', { email }) : t('settings:usersPage.toasts.resent', { email });
    showToast({ type: 'success', message });
    return;
  }
  if (!delivery.inviteUrl) {
    // The server could not make a link at all: there is nothing to copy.
    showToast({ type: 'warning', message: t('settings:usersPage.toasts.noInviteLink', { email }), duration: 0 });
    return;
  }
  const message =
    kind === 'invite' ? t('settings:usersPage.toasts.inviteManual', { email }) : t('settings:usersPage.toasts.resendManual', { email });
  showToast({
    type: 'warning',
    message,
    duration: 0,
    copyValue: delivery.inviteUrl,
    copyLabel: t('settings:usersPage.toasts.copyLink'),
    copiedLabel: t('settings:usersPage.toasts.copied'),
  });
}
