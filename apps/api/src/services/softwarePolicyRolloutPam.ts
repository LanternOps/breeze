import type { LoadedPolicy, PamBridgeInput, PamBridgeVerdict } from './pamBridge';
import { matchPathGlob, matchPoliciesAgainst } from './pamBridge';

type ExecutableRule = NonNullable<LoadedPolicy['rules']['executable']>[number];
type PamDecision = 'allowlist' | 'blocklist' | 'audit' | null;
type Observation = Omit<PamBridgeInput, 'orgId' | 'deviceId'>;

export type PamVerdictChange = {
  path: string;
  before: PamDecision;
  after: PamDecision;
};

function pamDecision(verdict: PamBridgeVerdict): PamDecision {
  return verdict.match ?? (verdict.auditMatches.length ? 'audit' : null);
}

export function previewPamVerdicts(
  orgId: string,
  deviceId: string,
  observations: readonly Observation[],
  legacy: LoadedPolicy[],
  additive: LoadedPolicy[],
): PamVerdictChange[] {
  const changes = new Map<string, PamVerdictChange>();
  for (const observation of observations) {
    const input = { orgId, deviceId, ...observation };
    const previous = matchPoliciesAgainst(input, legacy);
    const proposed = matchPoliciesAgainst(input, additive);
    const before = pamDecision(previous);
    const after = pamDecision(proposed);
    if (before === after) continue;
    const change = { path: observation.targetExecutablePath, before, after };
    changes.set(JSON.stringify(change), change);
  }
  return [...changes.values()];
}

function pathTokens(pathGlob: string): string[] {
  return pathGlob.replace(/\\/g, '/').toLowerCase().match(/\*+|[^*]/g)?.map(
    (part) => part.startsWith('**') ? '**' : part,
  ) ?? [];
}

function starAccepts(star: string, literal: string): boolean {
  return star === '**' || (star === '*' && literal !== '/');
}

/** Check intersection using the same star spans and separator rules as the PAM matcher. */
function pathGlobsOverlap(left: string, right: string): boolean {
  if (!left.includes('*')) return matchPathGlob(right, left);
  if (!right.includes('*')) return matchPathGlob(left, right);
  const a = pathTokens(left);
  const b = pathTokens(right);
  let below = new Uint8Array(b.length + 1);
  below[b.length] = 1;
  for (let j = b.length - 1; j >= 0; j--) {
    below[j] = b[j]!.startsWith('*') ? below[j + 1]! : 0;
  }
  for (let i = a.length - 1; i >= 0; i--) {
    const row = new Uint8Array(b.length + 1);
    const first = a[i]!;
    const firstIsStar = first.startsWith('*');
    row[b.length] = firstIsStar ? below[b.length]! : 0;
    for (let j = b.length - 1; j >= 0; j--) {
      const second = b[j]!;
      const secondIsStar = second.startsWith('*');
      if (firstIsStar && secondIsStar) {
        row[j] = below[j]! || row[j + 1]!;
      } else if (firstIsStar) {
        row[j] = below[j]! || (starAccepts(first, second) ? row[j + 1]! : 0);
      } else if (secondIsStar) {
        row[j] = row[j + 1]! || (starAccepts(second, first) ? below[j]! : 0);
      } else if (first === second) {
        row[j] = below[j + 1]!;
      }
    }
    below = row;
  }
  return below[0] === 1;
}

function executableSelectors(rule: ExecutableRule) {
  return (['sha256', 'signer', 'publisher', 'pathGlob'] as const).flatMap((field) => {
    const value = rule[field];
    if (!value) return [];
    return [{ field, value: field === 'pathGlob' ? value : value.trim().toLowerCase() }];
  });
}

function selectorsOverlap(
  first: ReturnType<typeof executableSelectors>[number],
  second: ReturnType<typeof executableSelectors>[number],
): boolean {
  // Selectors in different fields can match the same executable. An observed
  // request is required to establish that those properties occur together.
  if (first.field !== second.field) return true;
  return first.field === 'pathGlob'
    ? pathGlobsOverlap(first.value, second.value)
    : first.value === second.value;
}

/** Potential overlap between policies, including binaries with no elevation history. */
export function hasPotentialPamOverlap(policies: LoadedPolicy[]): boolean {
  const selectorsByPolicy = policies.map((policy) =>
    (policy.rules.executable ?? []).flatMap(executableSelectors),
  );
  for (let i = 0; i < selectorsByPolicy.length; i++) {
    for (let j = i + 1; j < selectorsByPolicy.length; j++) {
      if (selectorsByPolicy[i]!.some((first) =>
        selectorsByPolicy[j]!.some((second) => selectorsOverlap(first, second)),
      )) return true;
    }
  }
  return false;
}
