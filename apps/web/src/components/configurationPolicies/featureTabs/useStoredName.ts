import { useEffect, useState } from "react";
import { useReadEntity } from "./entityReads";

export type StoredName =
  | { status: "loading" }
  | { status: "known"; name: string }
  /** `missing`: the server knows no such row for this user. Otherwise the read failed. */
  | { status: "unknown"; missing: boolean };

/**
 * The name of a stored choice that the list beside it does not hold, read by
 * its id. Reads nothing without an endpoint or an id.
 */
export function useStoredName(itemEndpoint: string | undefined, id: string): StoredName {
  const url = itemEndpoint && id ? `${itemEndpoint}/${encodeURIComponent(id)}` : null;
  const readEntity = useReadEntity();
  const [read, setRead] = useState<{ url: string; answer: StoredName } | null>(null);
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    const answer = (value: StoredName) => {
      if (!cancelled) setRead({ url, answer: value });
    };
    void (async () => {
      try {
        const res = await readEntity(url);
        if (!res.ok) {
          answer({ status: "unknown", missing: res.status === 404 });
          return;
        }
        const name = (res.body?.data ?? res.body)?.name;
        answer(typeof name === "string" && name ? { status: "known", name } : { status: "unknown", missing: false });
      } catch (err) {
        console.error("[useStoredName] the stored choice could not be read:", err);
        answer({ status: "unknown", missing: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url, readEntity]);
  if (!url) return { status: "unknown", missing: false };
  // An answer for another id says nothing about this one.
  return read?.url === url ? read.answer : { status: "loading" };
}
