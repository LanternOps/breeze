import { fetchWithAuth } from "../../../stores/auth";
import { loadErrorFromStatus, loadErrorFromThrown } from "../../shared/states";

export type AskedPackageRead =
  | { status: "found"; row: Record<string, unknown> }
  /** The server answered that this person has no such package. */
  | { status: "notFound" }
  /** No answer, a server fault or an unusable body: nothing is known about it. */
  | { status: "unread" }
  /** The auth redirect takes over. */
  | { status: "sessionEnded" };

/** Reads one catalog package by its own id (GET /software/catalog/:id). */
export async function readAskedPackage(id: string): Promise<AskedPackageRead> {
  try {
    const response = await fetchWithAuth(`/software/catalog/${encodeURIComponent(id)}`);
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (!loadErrorFromStatus(response.status, body)) return { status: "sessionEnded" };
      return { status: response.status === 404 ? "notFound" : "unread" };
    }
    const row = (body as { data?: Record<string, unknown> | null } | null)?.data;
    return row?.id === id ? { status: "found", row } : { status: "unread" };
  } catch (err) {
    return { status: loadErrorFromThrown(err) ? "unread" : "sessionEnded" };
  }
}
