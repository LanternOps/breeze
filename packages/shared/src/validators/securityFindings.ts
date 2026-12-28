/** The request of `GET /security/findings` (#15677). Lists are comma-separated. */
import { z } from 'zod';
import { DEFAULT_FINDING_STATES, FINDING_SEVERITIES, FINDING_STATES, type FindingState } from '../types/securityFindings';
import { LIST_PAGE_SIZES } from './listPreferences';

const MAX_LIST_ENTRIES = 50;

/** 'a,b' as a list without repeats. An empty entry reaches `entry`, which refuses it. */
const listOf = <T extends z.ZodType<string, string>>(entry: T) =>
  z
    .string()
    .transform((text) => [...new Set(text.split(',').map((word) => word.trim()))])
    .pipe(z.array(entry).max(MAX_LIST_ENTRIES));

const flag = z.enum(['true', 'false']).transform((value) => value === 'true');
/** With an offset, and within the years 1 to 9999 in UTC: Postgres has no year 0. */
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((text) => {
    const year = new Date(text).getUTCFullYear();
    return year >= 1 && year <= 9999;
  }, 'date out of range');
/** Postgres holds no NUL in a text value. */
const withoutNul = (text: string) => !text.includes('\0');

const scopeFields = {
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  deviceId: z.string().guid().optional(),
  /** Taken from a system caller only; the route refuses it from anyone else. */
  partnerId: z.string().guid().optional(),
};

/** Whose findings: everything the caller sees where an id is left out. */
export const findingScopeQuerySchema = z.object(scopeFields);
export type FindingScopeQuery = z.infer<typeof findingScopeQuerySchema>;

export const findingListQuerySchema = z
  .object({
    ...scopeFields,
    state: listOf(z.enum(FINDING_STATES)).optional(),
    /**
     * Stored words. Not a closed set: a vendor may send a word that Breeze does not know.
     * security_threats keeps status and severity in Postgres enums, which refuse a word
     * of another source, so SQL compares those columns as text.
     */
    status: listOf(z.string().min(1).max(30).refine(withoutNul, 'invalid character')).optional(),
    severity: listOf(z.enum(FINDING_SEVERITIES)).optional(),
    /** The keys of the EDR framework's providers live in the API, so only the form is checked here. */
    source: listOf(z.string().regex(/^[a-z][a-z0-9_-]{0,29}$/, 'unknown source')).optional(),
    category: z.string().trim().min(1).max(128).refine(withoutNul, 'invalid character').optional(),
    search: z.string().trim().min(2).max(200).refine(withoutNul, 'invalid character').optional(),
    from: instant.optional(),
    to: instant.optional(),
    hasIncident: flag.optional(),
    disconnected: flag.default(false),
    sort: z.enum(['severity', 'detectedAt']).default('severity'),
    dir: z.enum(['asc', 'desc']).default('desc'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().pipe(z.literal(LIST_PAGE_SIZES)).default(50),
  })
  // The open view, unless the request names a state or a stored word.
  .transform((query) => ({
    ...query,
    state: query.state ?? (query.status ? undefined : ([...DEFAULT_FINDING_STATES] as FindingState[])),
  }));
export type FindingListQuery = z.infer<typeof findingListQuerySchema>;
