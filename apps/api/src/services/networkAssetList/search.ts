/** The search of the network asset list (#15699). */
import type { SQL } from 'drizzle-orm';
import { invalidListQuery } from '../deviceListQuery/errors';

export function networkAssetSearch(_search: string): SQL {
  throw invalidListQuery('This list does not take "search"', ['search']);
}
