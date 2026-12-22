/**
 * #12952 — the fixture loader every outcome-eval set goes through. A case is
 * only scoreable against its expectation, so a case without one (or with a
 * malformed one) is refused at load time, naming the case, instead of being
 * scored as a silent pass or skipped.
 */
import type { z } from 'zod';

export class FixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FixtureError';
  }
}

export function loadCases<S extends z.ZodType>(set: string, schema: S, raw: readonly unknown[]): z.infer<S>[] {
  if (raw.length === 0) throw new FixtureError(`${set} has no cases`);
  const seen = new Set<string>();
  return raw.map((item, index) => {
    const id = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
      ? (item as { id: string }).id
      : `#${index}`;
    const parsed = schema.safeParse(item);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      throw new FixtureError(`${set} case ${id}: ${issues}`);
    }
    if (seen.has(id)) throw new FixtureError(`${set}: duplicate case id ${id}`);
    seen.add(id);
    return parsed.data;
  });
}
