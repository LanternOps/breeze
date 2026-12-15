import { withSystemDbAccessContext } from '../../../db';
import { buildKnownFlowSlugsQuery } from '../../../services/flows/agentFlowTools';

/** Which of `slugs` name an enabled flow an agent of the org may run on demand. */
export function knownFlowSlugs(orgId: string, slugs: string[]): Promise<string[]> {
  return withSystemDbAccessContext(async () => (await buildKnownFlowSlugsQuery({ orgId, partnerId: null }, slugs)!).map((r) => r.slug));
}
