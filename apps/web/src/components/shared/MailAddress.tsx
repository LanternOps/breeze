import { Fragment } from 'react';

/**
 * A mail address as text. In a narrow column it breaks before its `@` and
 * before each dot. Give the box around it `break-words`, never `break-all`:
 * that one breaks inside a word although one of these breaks would do. The
 * breaks are no characters: a search and a copy get the address whole.
 */
export function MailAddress({ email }: { email: string }) {
  const at = email.lastIndexOf('@');
  if (at < 1) return <>{email}</>;
  const pieces = [email.slice(0, at), email.slice(at)].flatMap((side) => side.split(/(?=\.)/));
  return <>{pieces.map((piece, i) => <Fragment key={i}>{i > 0 && <wbr />}{piece}</Fragment>)}</>;
}
