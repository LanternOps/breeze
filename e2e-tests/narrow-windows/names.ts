/** The long texts that every made-up answer uses, and the ids they hang on. */

/** One word of 50 letters with no place to break. */
export const WORD = 'Supercalifragilisticexpialidociousantidisestablish';
/** A German compound, as one customer name or ticket subject can be. */
export const COMPOUND = 'Donaudampfschifffahrtsgesellschaftskapitänsmützenlager';
/** A name of four words. */
export const FOUR_WORDS = 'Northwind Harbour Logistics Partners';
/** An address of 60 characters. */
export const EMAIL = 'accounts.receivable.and.purchasing.department.zz@example.com';
/** A web address of 60 characters. */
export const URL_60 = 'https://example.com/customers/northwind-harbour-logistics/zz';

export const ID = {
  partner: '10000000-0000-4000-8000-000000000001',
  user: '10000000-0000-4000-8000-000000000002',
  org: '10000000-0000-4000-8000-000000000003',
  otherOrg: '10000000-0000-4000-8000-000000000004',
  site: '10000000-0000-4000-8000-000000000005',
  device: '10000000-0000-4000-8000-000000000006',
  alert: '10000000-0000-4000-8000-000000000007',
  ticket: '10000000-0000-4000-8000-000000000008',
  invoice: '10000000-0000-4000-8000-000000000009',
  quote: '10000000-0000-4000-8000-00000000000a',
  contract: '10000000-0000-4000-8000-00000000000b',
  script: '10000000-0000-4000-8000-00000000000c',
  policy: '10000000-0000-4000-8000-00000000000d',
  other: '10000000-0000-4000-8000-00000000000e',
} as const;

/** The day every answer is from. The page's own clock is set to it as well (see stage.ts). */
export const NOW = '2026-10-14T09:30:00.000Z';
export const EARLIER = '2026-10-13T08:15:00.000Z';
export const LATER = '2026-11-14T09:30:00.000Z';
