import type { ToolSourceDto } from './api';

/** A finished discovery moves `lastDiscoveredAt`; a failed one only leaves the source in error. */
export function discoveryEnded(before: ToolSourceDto, now: ToolSourceDto): boolean {
  return now.lastDiscoveredAt !== before.lastDiscoveredAt
    || (now.status === 'error' && now.updatedAt !== before.updatedAt);
}
