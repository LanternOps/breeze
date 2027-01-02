/** Product catalog events. Nothing reads them, so nothing is stored: see `invoiceEvents.ts`. */
interface CatalogEventEnvelope {
  catalogItemId: string;
  partnerId: string;
  actorUserId?: string | null;
}

export type CatalogEvent = CatalogEventEnvelope & {
  type: 'catalog.item.created' | 'catalog.item.updated' | 'catalog.item.archived' | 'catalog.item.price_changed';
};

export async function emitCatalogEvent(_event: CatalogEvent): Promise<void> {}
