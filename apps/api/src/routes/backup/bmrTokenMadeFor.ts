import { targetPathsShapeIssue } from './schemas';

/**
 * What a recovery token was made for, for a person who has to tell one token
 * from another. `targetConfig` is free JSON that somebody typed: it can hold
 * notes, paths and storage keys. So nothing of it is copied. Each field here is
 * worked out from a key that Breeze itself reads, and is absent when that key
 * is absent or holds something else than expected.
 */
export interface TokenMadeFor {
  restoreKind?: 'full' | 'selective' | 'bare_metal';
  /** How many files or folders go to another place than their own. Absent also when the stored mapping cannot be read. */
  mappedPathCount?: number;
  /** The token names the bare-metal recovery that it belongs to. A label for a person, not a proof. */
  fromRecovery?: true;
}

const RESTORE_KINDS = ['full', 'selective', 'bare_metal'] as const;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The helper's own rule (agent `targetPathsFromConfig`): the top level, or else the provider part. */
function mappedPathCount(config: Record<string, unknown>): number {
  const nested = isPlainObject(config.providerConfig) ? config.providerConfig.targetPaths : undefined;
  const places = [config.targetPaths, nested];
  // The helper refuses the whole object when one of the two cannot be read.
  if (places.some((paths) => targetPathsShapeIssue(paths, 'targetPaths') !== null)) return 0;
  const [top = 0, below = 0] = places.map((paths) => (isPlainObject(paths) ? Object.keys(paths).length : 0));
  return top || below;
}

export function tokenMadeFor(restoreType: string, targetConfig: unknown): TokenMadeFor {
  const config = isPlainObject(targetConfig) ? targetConfig : {};
  const restoreKind = RESTORE_KINDS.find((kind) => kind === restoreType);
  const mapped = mappedPathCount(config);
  const recovery = config.bareMetalRecoveryId;
  return {
    ...(restoreKind ? { restoreKind } : {}),
    ...(mapped > 0 ? { mappedPathCount: mapped } : {}),
    ...(restoreKind === 'bare_metal' && typeof recovery === 'string' && UUID.test(recovery) ? { fromRecovery: true as const } : {}),
  };
}
