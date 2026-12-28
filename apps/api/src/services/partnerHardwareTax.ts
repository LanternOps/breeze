import { eq } from 'drizzle-orm';
import { db } from '../db';
import { partners } from '../db/schema';

/** "Auto-tax hardware items" (Billing defaults): is newly imported hardware taxable? Null: the partner could not be read. */
export async function partnerTaxesHardware(partnerId: string): Promise<boolean | null> {
  const [row] = await db
    .select({ autoTaxHardware: partners.autoTaxHardware })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);
  return row?.autoTaxHardware ?? null;
}
