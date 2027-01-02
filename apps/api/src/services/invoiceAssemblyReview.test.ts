import { expect, it } from 'vitest';
import { workOnDraftError } from './invoiceAssemblyReview';
import type { InvoiceServiceErrorCode } from './invoiceTypes';

it('refuses with a code of the list, and the drafts that the page asks about', () => {
  // The type check is the test of the list: a code that is not in it does not compile here.
  const code: InvoiceServiceErrorCode = 'WORK_ON_DRAFT';
  const onDrafts = { drafts: [], hidden: 1, shared: 1, of: 2, seen: 'a'.repeat(64) };
  expect(workOnDraftError(onDrafts)).toMatchObject({ status: 409, code, details: { onDrafts } });
});
