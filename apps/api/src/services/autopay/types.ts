import type { db } from '../../db';
export type Tx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
/**
 * `invoice_autopay_schedules.state_reason` of a payment on hold because nobody
 * could confirm that its old notice went out. Staff decide; no pass plans it again.
 */
export const NOTICE_DELIVERY_FAILED_REASON = 'delivery_failed';
export interface RenderedNotice {
  subject: string;
  html: string;
  text: string;
  frozen: Record<string, string | number | null>;
}

export {autopayScheduleTermsSchema,autopayFeeTermsSchema,autopayConsentSnapshotSchema,AUTOPAY_SNAPSHOT_KEYS,type AutopayConsentSnapshot} from '@breeze/shared';
