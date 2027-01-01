/**
 * No question can be sent now: an answer is on its way. While a step waits for
 * approval one can: the server then ends the wait, without carrying the step
 * out, and answers the new question.
 */
export const chatBusy = (c: { isStreaming: boolean; approvalNeeded: boolean; turns: string[] }): boolean =>
  c.isStreaming && !(c.approvalNeeded && c.turns.length < 2);
