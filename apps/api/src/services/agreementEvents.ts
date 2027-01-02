/** Agreement lifecycle events. Nothing reads them, so nothing is stored: see `invoiceEvents.ts`. */
export type AgreementEventType =
  | 'agreement.sent'
  | 'agreement.viewed'
  | 'agreement.signed'
  | 'agreement.declined'
  | 'agreement.voided'
  | 'agreement.expired';

export interface AgreementEvent {
  type: AgreementEventType;
  requestId: string;
  orgId: string;
  partnerId: string;
  /** For signed: who produced it. A consumer must be able to tell an
   *  MSP-recorded signature from a customer one without re-reading the row. */
  origin?: 'customer' | 'on_behalf';
  /** The tech who acted (send / void / record-signed). Null/absent for customer + system events. */
  actorUserId?: string | null;
}

export async function emitAgreementEvent(_event: AgreementEvent): Promise<void> {}

/** For the staff routes, which hold an org id but not the partner id. */
export async function emitAgreementEventForOrg(_event: Omit<AgreementEvent, 'partnerId'>): Promise<void> {}
