// The Option key of a Mac viewer in "Type what I see" (#15055).
//
// On a Mac, Option types: Option+E opens an accent, Option+S is ß. On a Windows
// or Linux device Alt is a command key, and an Alt pressed and released with
// nothing in between moves the focus to a program's menu. So the key-down of
// Option is held back until the next event shows what it was for: text (nothing
// is sent), or a shortcut, click, drag or scroll (Alt goes down first).

type HeldKeyDown = Record<string, unknown>;

export class OptionHold {
  private keyDown: HeldKeyDown | null = null;
  private typedText = false;
  private shiftWentDown = false;

  /** Option went down: keep its key_down back. */
  hold(keyDown: HeldKeyDown): void {
    if (this.keyDown) return;
    this.keyDown = keyDown;
    this.typedText = false;
    this.shiftWentDown = false;
  }

  /** A key was left to the browser, or a composition started: Option was for text. */
  usedForText(): void {
    this.typedText = true;
  }

  /** Alt is needed on the remote now: the key_down to send first, if it is still held back. */
  take(): HeldKeyDown | null {
    const keyDown = this.keyDown;
    this.clear();
    return keyDown;
  }

  shiftDown(): void {
    this.shiftWentDown = true;
  }

  /**
   * Shift was released. Pressed under Option, the two are a chord of their own
   * (Alt+Shift switches the input language on Windows), so Alt is needed now.
   * Pressed before Option, it belongs to the previous letter; a lone Alt after
   * it would not be the chord either, so none is sent.
   */
  shiftUp(): HeldKeyDown | null {
    if (!this.keyDown || this.typedText) return null;
    if (this.shiftWentDown) return this.take();
    this.typedText = true;
    return null;
  }

  /** Option was released: the key_down to send first when it was pressed for its own sake. */
  release(): HeldKeyDown | null {
    const typedText = this.typedText;
    const keyDown = this.take();
    return typedText ? null : keyDown;
  }

  /** Focus lost, mode changed: an Option that was never sent needs no release. */
  clear(): void {
    this.keyDown = null;
    this.typedText = false;
    this.shiftWentDown = false;
  }
}
