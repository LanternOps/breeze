/**
 * "An alert changed on another screen", the sibling of `findingsRefreshSignal`.
 *
 * The Systems tab refreshes on focus at most once a minute, so a technician who
 * resolved an alert on its page and went back would still see it listed. The
 * page marks the change, and Systems then refreshes whatever the clock says.
 */
let revision = 0;

export function markAlertsChanged(): void {
  revision += 1;
}

export function alertsChangedRevision(): number {
  return revision;
}
