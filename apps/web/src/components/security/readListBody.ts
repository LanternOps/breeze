import { navigateTo } from '@/lib/navigation';
import { readBody } from '../shared/states';

/** The parsed body of a list's answer. An ended session goes to the login page. */
export async function readListBody<T>(res: Response): Promise<T> {
  if (res.status === 401) void navigateTo('/login', { replace: true });
  return readBody<T>(res);
}

/** The rows of an answer. One without a list is a failed read, not "there is none". */
export function rowsIn<T>(rows: T[] | undefined): T[] {
  if (!Array.isArray(rows)) throw new Error('[readListBody] the answer holds no list');
  return rows;
}
