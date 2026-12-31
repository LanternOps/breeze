/**
 * What Breeze asks when it cannot tell for certain whether an invoice is in the
 * accounting system already (#15344). The API keeps the open question on the
 * invoice's mapping row, sends it with the 409 of a push and with the invoice
 * detail, and the sync card offers the answers.
 */
export type AccountingPushQuestionKind =
  /** An invoice there has our number and our customer, but not the same money. */
  | 'differs'
  /** More than one does. */
  | 'several'
  /** Our number belongs to somebody else's invoice there, so ours may be there under another number. */
  | 'taken'
  /** Nothing has our number, but an invoice of our customer looks like this one. */
  | 'other_number'
  /** Nothing there looks like it, and an earlier push was never confirmed. */
  | 'absent';

export interface AccountingFoundInvoice {
  remoteId: string;
  number: string | null;
  /** Major-unit decimal string. */
  total: string | null;
  currency: string | null;
  /** ISO date. */
  date: string | null;
  /** `candidate`: it may be this invoice. The others only explain why our number is not free. */
  role: 'candidate' | 'other_customer' | 'other_invoice';
  /** "Link this invoice" is possible: a candidate of our customer, in our currency. */
  canLink: boolean;
}

export interface AccountingPushQuestionFacts {
  kind: AccountingPushQuestionKind;
  /** The number of the invoice in Breeze. */
  number: string;
  found: AccountingFoundInvoice[];
  /** "Create a new one" is possible. Never while an invoice there has our number and our customer. */
  canCreate: boolean;
}

export interface AccountingPushQuestion extends AccountingPushQuestionFacts {
  /** Names this question. An answer carries it; an answer to any other question sends nothing. */
  id: string;
  askedAt: string;
}

/** Body of `POST /accounting/:provider/invoices/:invoiceId/push` when it answers a question. */
export type AccountingPushAnswer =
  | { questionId: string; choice: 'create' }
  | { questionId: string; choice: 'link'; remoteId: string };
