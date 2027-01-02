/**
 * Discovery against real columns: `tool_source_tools.name` and
 * `qualified_name` hold 64 characters, and a server may offer a longer name.
 * The unit suite mocks the database, so it never sees Postgres refuse a value
 * (22001), which used to end the whole run and keep the good tools away.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { toolSources, toolSourceTools } from '../../db/schema';
import { discoverSource } from '../../services/toolSources/discovery';
import { createPartner } from './db-utils';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null,
};

describe('tool source discovery and names that do not fit', () => {
  it('stores the good tools of the server and names the others as left out', async () => {
    const partner = await createPartner();
    const sourceId = await withDbAccessContext(SYSTEM_CTX, async () => {
      const [row] = await db.insert(toolSources).values({
        orgId: null, partnerId: partner.id, slug: 'acme', name: 'Acme', kind: 'mcp',
        endpointUrl: 'https://mcp.example.com/mcp', credentialOrigin: 'https://mcp.example.com',
      }).returning({ id: toolSources.id });
      return row!.id;
    });
    const tooLong = 'a'.repeat(65);
    const tooLongWithSlug = 'b'.repeat(60);
    // The summary cuts a name at 256: here in the middle of a character of two units, which jsonb refuses.
    const cutInACharacter = `${'c'.repeat(255)}\u{1F600}`;
    const fits = 'd'.repeat(58);
    const client = {
      initialize: async () => ({ protocolVersion: '2025-06-18' }),
      listTools: async () => [tooLong, tooLongWithSlug, cutInACharacter, fits, 'bad name', 'get_widget'].map((name) => ({ name, inputSchema: { type: 'object' } })),
    };

    const outcome = await discoverSource(sourceId, { clientFactory: () => client as never });

    expect(outcome).toMatchObject({ status: 'active', added: 3 });
    const { tools, source } = await withDbAccessContext(SYSTEM_CTX, async () => ({
      tools: await db.select({ name: toolSourceTools.name, lastError: toolSourceTools.lastError })
        .from(toolSourceTools).where(eq(toolSourceTools.sourceId, sourceId)).orderBy(toolSourceTools.name),
      source: (await db.select().from(toolSources).where(eq(toolSources.id, sourceId)))[0]!,
    }));
    expect(tools).toEqual([
      { name: 'bad name', lastError: 'name_not_addressable' },
      { name: fits, lastError: null },
      { name: 'get_widget', lastError: null },
    ]);
    expect(source.lastDiscoveredAt).toBeInstanceOf(Date);
    expect(source.lastDiscoverySummary?.skipped).toEqual(
      [tooLong, tooLongWithSlug, 'c'.repeat(255), 'bad name'].map((name) => ({ name, reason: 'name_not_addressable' })),
    );
  });
});
