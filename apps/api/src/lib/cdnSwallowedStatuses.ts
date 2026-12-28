/**
 * Statuses whose body the CDN in front of the hosted API replaces with its own
 * error page, so that a reader never sees what the API said. 500, 503 and every
 * 4xx pass through. Tests hold what a person must be able to read against it.
 */
export const CLOUDFLARE_SWALLOWED_STATUSES = [502, 504] as const;
