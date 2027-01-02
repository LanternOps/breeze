import type { ObjectAction } from '../list/types';
import type { RecordAction, RecordActionConfirm } from './types';

/** `confirm` here overrides the registry's; without it the registry's stays. */
type Confirms = Pick<Extract<RecordActionConfirm, { confirm: 'destructive' }>, 'confirmation' | 'tone'> & { confirm?: 'destructive' };
type Overrides<T> = Partial<Omit<ObjectAction<T, never>, 'id' | 'confirm' | 'href' | 'hint'>> & Pick<RecordAction<T>, 'testId' | 'hint' | 'describedByScopeLine'> & { href?: string };

export type RecordActionOverrides<T> = Overrides<T> &
  (Confirms | Extract<RecordActionConfirm, { confirm: 'warning' }> | { confirm: 'none'; confirmation?: never; tone?: 'default' });

/**
 * A registry action on the record's header. The registry says that an action is
 * confirmed, not by whom, and most of its `run`s open a dialog themselves: the
 * page says it here, `'own'` or the words of the shell's dialog. For an action
 * the registry does not confirm the answer is not used.
 */
export function recordAction<T, Q = never>(action: ObjectAction<T, Q>, overrides: RecordActionOverrides<T>): RecordAction<T> {
  const { confirmation, tone, ...rest } = overrides;
  const confirm = overrides.confirm ?? action.confirm ?? 'none';
  // A list's `href` and `hint` are asked for each row; the header is given its own.
  const { href: _href, hint: _hint, ...own } = action;
  const merged = { ...own, ...rest, confirm };
  return (confirm === 'none' ? merged : { ...merged, confirmation, tone }) as RecordAction<T>;
}
