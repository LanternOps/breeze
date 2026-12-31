/**
 * The composer's text after a refused send gives its message back: the
 * refused text first, then whatever was typed while it was on its way. The
 * box stays typable during a reply, so neither may replace the other.
 */
export function restoredDraft(refused: string, current: string): string {
  const typed = current.trim();
  return typed === '' || typed === refused ? refused : `${refused}\n${current}`;
}
