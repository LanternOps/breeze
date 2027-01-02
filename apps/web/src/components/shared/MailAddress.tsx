/**
 * A mail address as text. In a narrow column it breaks before its `@` first.
 * Give the box around it `break-words`, never `break-all`: that one breaks
 * inside a word although the break at the `@` would do.
 */
export function MailAddress({ email }: { email: string }) {
  const at = email.lastIndexOf('@');
  if (at < 1) return <>{email}</>;
  return <>{email.slice(0, at)}<wbr />{email.slice(at)}</>;
}
