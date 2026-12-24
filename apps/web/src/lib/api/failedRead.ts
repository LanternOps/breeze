/**
 * The error of a failed response, with its status and body for
 * `loadErrorFromThrown`: a refusal is not a fault, and an ended session is neither.
 */
export async function failedRead(res: Response, what: string): Promise<Error> {
  const body: unknown = await res.json().catch(() => null);
  const said = (body as { error?: unknown } | null)?.error;
  return Object.assign(new Error(typeof said === 'string' && said ? said : `${what}: ${res.status}`), { status: res.status, body });
}

/** The list of an answer. A 200 without it is a failed read, not "none". */
export function listIn<T>(list: T[] | undefined, what: string): T[] {
  if (!Array.isArray(list)) throw new Error(`${what}: the answer has no list`);
  return list;
}
