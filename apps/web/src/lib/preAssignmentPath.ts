/** Appends `partnerId` to a holding-area path when the caller names one. */
export function preAssignmentPath(path: string, partnerId: string | null | undefined): string {
  if (!partnerId) return path;
  return `${path}${path.includes('?') ? '&' : '?'}partnerId=${encodeURIComponent(partnerId)}`;
}
