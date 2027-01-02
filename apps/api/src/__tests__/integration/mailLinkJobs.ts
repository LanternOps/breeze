/**
 * Runs the mails that stored requests are waiting for, through the real
 * processors and without BullMQ. For suites that test what surrounds a mailed link
 * (services/mailLinks); the queue and the timer are covered in
 * mailLinkDurability.integration.test.ts.
 */
import { asc, eq } from 'drizzle-orm';
import { mailLinks } from '../../db/schema';
import { handleAuthEmailJob } from '../../jobs/authEmailWorker';
import { processPortalSelfRegistrationJob } from '../../services/portalSelfRegistration/worker';
import { getTestDb } from './setup';

/** The outcome of each request that was waiting, oldest first. */
export async function runMailLinkJobs(): Promise<string[]> {
  const waiting = await getTestDb()
    .select({ id: mailLinks.id, purpose: mailLinks.purpose })
    .from(mailLinks)
    .where(eq(mailLinks.mailState, 'waiting'))
    .orderBy(asc(mailLinks.createdAt));
  const outcomes: string[] = [];
  for (const { id, purpose } of waiting) {
    const data = { kind: 'mail-link' as const, id };
    if (purpose === 'portal_self_register') outcomes.push(await processPortalSelfRegistrationJob({ data, timestamp: Date.now() }));
    else await handleAuthEmailJob(data);
  }
  return outcomes;
}
