import { vi } from 'vitest';

/** A WebSocket that opens, answers and closes only when the test says so. */
export class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code?: number }) => void) | null = null;
  close = vi.fn(() => { this.drop(); });
  constructor(readonly url: string, readonly protocols?: string[]) {
    super();
    FakeSocket.all.push(this);
  }
  send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
    this.onopen?.();
  }
  receive(data: string) {
    this.dispatchEvent(new MessageEvent('message', { data }));
    this.onmessage?.({ data });
  }
  /** The connection ends without the page asking. */
  drop() {
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
    this.onclose?.({});
  }
}
