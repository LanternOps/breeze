import { createContext } from "react";
import { fetchWithAuth } from "../../stores/auth";
import { readBody } from "../shared/states";
import type { SoftwarePolicyCoverage } from "./softwarePolicyCompetitors";

/** How many device numbers the rows of a list read at the same time. */
const AT_ONCE = 4;

/** Changes when the numbers on screen are to be read again (the page's Refresh). */
export const PolicyCoverageVersionContext = createContext(0);

const running = new Map<string, Promise<SoftwarePolicyCoverage>>();

/**
 * How many devices a policy governs, and which policy wins on the others. Those
 * who ask while a read runs share it: a list draws each row as a table row and
 * as a phone card.
 */
export function readPolicyCoverage(policyId: string): Promise<SoftwarePolicyCoverage> {
  const shared = running.get(policyId);
  if (shared) return shared;
  const read = (async () => {
    const data = (await readBody<{ data?: SoftwarePolicyCoverage } | null>(
      await fetchWithAuth(`/software-policies/${policyId}/coverage`),
    ))?.data;
    if (
      typeof data?.appliesToDeviceCount !== "number" ||
      typeof data.assignedDeviceCount !== "number" ||
      !Array.isArray(data.overriddenBy)
    ) {
      throw new Error("malformed response");
    }
    return data;
  })().finally(() => {
    if (running.get(policyId) === read) running.delete(policyId);
  });
  running.set(policyId, read);
  return read;
}

/** Nobody who asks from now on gets the answer of a read that began before. */
export function forgetRunningCoverage(): void {
  running.clear();
}

type Turn = { start(): void };
const waiting: Turn[] = [];
let active = 0;

function next(): void {
  while (active < AT_ONCE && waiting.length > 0) {
    active += 1;
    waiting.shift()!.start();
  }
}

/**
 * The same read for a row of a list: a few run at a time, the others wait their
 * turn. The returned function gives the turn up; a read that began still ends.
 */
export function queuePolicyCoverage(
  policyId: string,
  onAnswer: (coverage: SoftwarePolicyCoverage) => void,
  onFailure: (err: unknown) => void,
): () => void {
  let wanted = true;
  const turn: Turn = {
    start() {
      readPolicyCoverage(policyId)
        .then((coverage) => { if (wanted) onAnswer(coverage); }, (err: unknown) => { if (wanted) onFailure(err); })
        .finally(() => {
          active -= 1;
          next();
        });
    },
  };
  waiting.push(turn);
  next();
  return () => {
    wanted = false;
    const place = waiting.indexOf(turn);
    if (place !== -1) waiting.splice(place, 1);
  };
}
