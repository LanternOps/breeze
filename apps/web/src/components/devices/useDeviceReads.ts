import { useCallback, useEffect, useRef, useState } from "react";

export type DeviceRead<T> =
  | { state: "loading" }
  | { state: "error" }
  | { state: "ready"; data: T };

const LOADING = { state: "loading" } as const;

/**
 * One read per device id, each with its own state. A read starts when its id
 * appears, is dropped when the id goes, and runs again only through `retry`.
 * `read` must be a stable function. It gets no abort signal: with one,
 * fetchWithAuth drops its own time limit and a stalled read would never fail.
 * A dropped read runs to its end and its answer is ignored.
 */
export function useDeviceReads<T>(
  ids: readonly string[],
  read: (id: string) => Promise<T>,
) {
  const [reads, setReads] = useState<Record<string, DeviceRead<T>>>({});
  const running = useRef(new Map<string, AbortController>());

  const retry = useCallback(
    (id: string) => {
      running.current.get(id)?.abort();
      const controller = new AbortController();
      running.current.set(id, controller);
      const settle = (next: DeviceRead<T>) => {
        if (controller.signal.aborted) return;
        setReads((prev) => ({ ...prev, [id]: next }));
      };
      settle(LOADING);
      read(id).then(
        (data) => settle({ state: "ready", data }),
        (err) => {
          if (!controller.signal.aborted)
            console.error("[DeviceCompare] device read failed", err);
          settle({ state: "error" });
        },
      );
    },
    [read],
  );

  useEffect(() => {
    running.current.forEach((controller, id) => {
      if (ids.includes(id)) return;
      controller.abort();
      running.current.delete(id);
    });
    setReads((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([id]) => ids.includes(id))),
    );
    ids.forEach((id) => {
      if (!running.current.has(id)) retry(id);
    });
  }, [ids, retry]);

  useEffect(() => {
    const controllers = running.current;
    return () => {
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, []);

  const get = useCallback(
    (id: string): DeviceRead<T> => reads[id] ?? LOADING,
    [reads],
  );
  return { get, retry };
}
