/**
 * Goes up whenever the organization in view changes (`stores/orgStore` tells it).
 * For shared parts that must know whether what they hold is still of the
 * organization in view, without loading the store.
 */
let stamp = 0;
export const orgScopeStamp = (): number => stamp;
export const orgScopeChanged = (): void => { stamp += 1; };
