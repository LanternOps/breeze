import { navigateTo } from '@/lib/navigation';
import { readBody } from '../shared/states';

/** The parsed body of a list's answer. An ended session goes to the login page. */
export async function readListBody<T>(res: Response): Promise<T> {
  if (res.status === 401) void navigateTo('/login', { replace: true });
  return readBody<T>(res);
}
