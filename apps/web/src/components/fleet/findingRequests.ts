import { acquire } from '@/lib/fetchLimiter';

/** How many requests the page sends at the same time for one thing the person did. */
const AT_ONCE = 5;

/** Waits for a turn; the answer gives it back. Reading and dismissing do not wait for each other. */
export const requestTurn = (what: 'read' | 'dismiss'): Promise<() => void> => acquire(`fleet-findings:${what}`, AT_ONCE);
