import { getEventBus, type BreezeEvent } from '../../../services/eventBus';

/** Collects every event this process publishes on the bus, in order. */
export function recordPublishedEvents() {
  const events: BreezeEvent[] = [];
  const stop = getEventBus().subscribe('*', async (event) => { events.push(event); });
  return {
    of: (orgId: string) => events.filter((event) => event.orgId === orgId),
    clear: () => { events.length = 0; },
    stop,
  };
}
