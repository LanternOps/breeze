/** `#step-<id>` names a step of the flow on the page; other keys of the address (`from=@…`) stay beside it. */
const STEP_HASH_PREFIX = 'step-';

/** The hash with `lead` in front, and its `key=value` parts as they are. */
export function hashLedBy(hash: string, lead: string): string {
  return `#${[lead, ...hash.replace(/^#/, '').split('&').filter((part) => part.includes('='))].join('&')}`;
}

/** The id of the step's element. */
export const stepAnchor = (stepId: string): string => `${STEP_HASH_PREFIX}${stepId}`;

export const hashWithStep = (hash: string, stepId: string): string => hashLedBy(hash, stepAnchor(stepId));

/** The step that the hash (without `#`) names, if any. */
export function stepOfHash(hash: string): string | undefined {
  const lead = hash.split('&', 1)[0]!;
  return lead.startsWith(STEP_HASH_PREFIX) ? lead.slice(STEP_HASH_PREFIX.length) : undefined;
}
