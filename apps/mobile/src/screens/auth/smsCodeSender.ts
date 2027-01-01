/**
 * The text message of the second factor, free of React Native so it can be
 * tested. One message goes out by itself for each challenge; every further one
 * needs a tap on Resend, and waits.
 */
export const RESEND_WAIT_SECONDS = 30;

export interface SmsCodeState {
  /** The challenge this state belongs to. */
  tempToken: string | null;
  /** `unknown`: no answer in time, so the message may still arrive. */
  phase: 'idle' | 'sending' | 'sent' | 'failed' | 'unknown';
  /** A message of this challenge went out, whatever a later Resend did. */
  delivered: boolean;
  /** When Resend opens, as a clock time: a count stands still in the background. */
  resendAt: number;
  error: string | null;
}

export const initialSmsCodeState: SmsCodeState = {
  tempToken: null,
  phase: 'idle',
  delivered: false,
  resendAt: 0,
  error: null,
};

export interface SmsCodeSenderDeps {
  send: (tempToken: string) => Promise<void>;
  now: () => number;
  onState: (state: SmsCodeState) => void;
  /** The server no longer knows this sign-in. */
  isExpired: (error: unknown) => boolean;
  onExpired: (tempToken: string) => void;
}

export function createSmsCodeSender(deps: SmsCodeSenderDeps) {
  let state = initialSmsCodeState;
  const set = (next: SmsCodeState) => {
    state = next;
    deps.onState(next);
  };

  async function send(tempToken: string): Promise<void> {
    const previous = state.tempToken === tempToken ? state : initialSmsCodeState;
    const resendAt = deps.now() + RESEND_WAIT_SECONDS * 1000;
    set({ ...previous, tempToken, phase: 'sending', resendAt, error: null });
    try {
      await deps.send(tempToken);
      if (state.tempToken !== tempToken) return;
      set({ ...state, phase: 'sent', delivered: true });
    } catch (err) {
      if (state.tempToken !== tempToken) return;
      if (deps.isExpired(err)) {
        set({ ...state, phase: 'failed' });
        deps.onExpired(tempToken);
        return;
      }
      const e = err as { name?: string; message?: string; statusCode?: number } | null;
      if (e?.name === 'FetchTimeoutError') {
        set({
          ...state,
          phase: 'unknown',
          error: 'The server did not answer in time. The code may still arrive.',
        });
        return;
      }
      set({
        ...state,
        phase: 'failed',
        error: e?.message || 'Could not send the code.',
        // The server counts a send it answered, so that one waits. A request
        // that never got there may be tried again at once.
        resendAt: typeof e?.statusCode === 'number' ? state.resendAt : 0,
      });
    }
  }

  return {
    /** Does nothing when this challenge already had its message, sent or failed. */
    sendFirst(tempToken: string): void {
      if (state.tempToken === tempToken) return;
      void send(tempToken);
    },
    resend(tempToken: string): void {
      if (state.phase === 'sending' || resendWaitSeconds(state, deps.now()) > 0) return;
      void send(tempToken);
    },
  };
}

export function resendWaitSeconds(state: SmsCodeState, now: number): number {
  return Math.max(0, Math.ceil((state.resendAt - now) / 1000));
}

export function resendLabel(state: SmsCodeState, now: number): string {
  if (state.phase === 'sending') return 'Sending code…';
  const seconds = resendWaitSeconds(state, now);
  return seconds > 0 ? `Resend code in ${seconds}s` : 'Resend code';
}

export function smsSubtitle(state: SmsCodeState, phoneLast4: string | null): string {
  const phone = phoneLast4 ? `the phone ending in ${phoneLast4}` : 'your phone';
  if (state.delivered) return `We sent a 6-digit code to ${phone}.`;
  if (state.phase === 'failed') return `We couldn't send a code to ${phone}.`;
  if (state.phase === 'unknown') return `We don't know yet whether a code was sent to ${phone}.`;
  return `Sending a 6-digit code to ${phone}…`;
}
