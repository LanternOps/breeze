import { vi } from 'vitest';

/** A WebSocket that opens, answers and closes only when the test says so. */
export class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  close = vi.fn(() => { this.dispatchEvent(new Event('close')); });
  constructor(readonly url: string, readonly protocols?: string[]) {
    super();
    FakeSocket.all.push(this);
  }
  open() { this.dispatchEvent(new Event('open')); }
  receive(data: string) { this.dispatchEvent(new MessageEvent('message', { data })); }
}
