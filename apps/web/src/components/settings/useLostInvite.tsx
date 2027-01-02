import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useLostAnswer } from '@/lib/useLostAnswer';
import { showToast } from '../shared/Toast';
import type { User } from './UserList';

export interface SentInvite {
  email: string;
  /** In the list before the press: that says nothing of this invitation. */
  listed: boolean;
  /** The person has the role and the access that were sent. */
  fits: (person: User) => boolean;
}

/** Both hold the same ids, in any order. */
export const sameIds = (a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean => {
  const [one, other] = [new Set(a ?? []), new Set(b ?? [])];
  return one.size === other.size && [...one].every((id) => other.has(id));
};

/**
 * After an invitation without an answer: the list of people shows whether the
 * person was added, and what became of the mail. For both forms that invite.
 */
export function useLostInvite({ readUsers, onFound, onUnknown }: {
  /** Throws when the list cannot be read. */
  readUsers: () => Promise<User[]>;
  /** As after an answer; the message comes from here. */
  onFound: () => void;
  /** The form was closed before it was known: read the list again. */
  onUnknown: () => void;
}) {
  const { t } = useTranslation('settings');
  const lost = useLostAnswer();
  /** The person is there, but not by this invitation. */
  const notByThis = useRef(false);
  const { begin: beginLook } = lost;

  const begin = useCallback(({ email, listed, fits }: SentInvite) => beginLook(async () => {
    const person = (await readUsers()).find((user) => user.email.toLowerCase() === email.toLowerCase());
    notByThis.current = listed || (!!person && !fits(person));
    if (!person || notByThis.current) return null;
    return { name: email, keep: onUnknown, done: () => {
      onFound();
      const [type, message] = person.inviteMail === 'sent' ? ['success', t('usersPage.lostInvite.foundSent', { email })] as const
        : person.inviteMail === 'pending' ? ['success', t('usersPage.lostInvite.foundPending', { email })] as const
        : person.inviteMail === 'not_sent' ? ['warning', t('usersPage.lostInvite.foundNotSent', { email })] as const
        : ['warning', t('usersPage.lostInvite.foundUnknown', { email })] as const;
      showToast({ type, message });
    } };
  }, () => {
    showToast({ type: 'warning', message: t('usersPage.lostInvite.closed', { email }) });
    onUnknown();
  }), [beginLook, readUsers, onFound, onUnknown, t]);

  const lostMessages = {
    notKnown: t('usersPage.lostInvite.notKnown'),
    savedBefore: t('usersPage.lostInvite.savedBefore', { email: lost.saved?.name }),
    open: t('common:lostAnswer.refusedOther'),
    absent: notByThis.current ? t('usersPage.lostInvite.wasListed') : t('usersPage.lostInvite.absent'),
  };
  /** `form` goes to `UserInviteForm`. */
  return { begin, press: lost.press, clear: lost.clear, form: { lost, lostMessages } };
}
