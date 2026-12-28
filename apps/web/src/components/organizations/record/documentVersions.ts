import type { OrgDocument } from '@/lib/api/orgDocuments';

/** The versions before `doc`, newest first, as the chain of replacements links them. */
export function earlierVersions(doc: OrgDocument, all: readonly OrgDocument[]): OrgDocument[] {
  const byId = new Map(all.map((row) => [row.id, row]));
  const chain: OrgDocument[] = [];
  const seen = new Set([doc.id]);
  let next = doc.supersedesDocumentId;
  while (next && !seen.has(next)) {
    seen.add(next);
    const row = byId.get(next);
    if (!row) break;
    chain.push(row);
    next = row.supersedesDocumentId;
  }
  return chain;
}

/**
 * The earlier versions the customer sees once the document after them is
 * hidden: the portal lists a visible version whose direct successor is not
 * visible (`documentsReadModel.ts`). `chain` is newest first.
 */
export function shownOnceHidden(chain: readonly OrgDocument[]): OrgDocument[] {
  return chain.filter((row, index) => row.portalVisible && !chain[index - 1]?.portalVisible);
}
