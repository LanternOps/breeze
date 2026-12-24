type KeyLike = Pick<KeyboardEvent, 'code' | 'key' | 'repeat' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>;

const MODIFIERS = [
  ['Control', 'ctrlKey'], ['Alt', 'altKey'], ['Shift', 'shiftKey'], ['Meta', 'metaKey'],
] as const;

const idOf = (e: Pick<KeyLike, 'code' | 'key'>) => e.code || e.key;
const isModifier = (id: string) => MODIFIERS.some(([name]) => id.startsWith(name));

/**
 * Keys that went down while input was closed (`MediaGate`). They stay unsent
 * until they are released and pressed again: otherwise the repeats of a held
 * Alt+F4 would reach the remote as soon as input opens. Always empty on a host
 * without `media`.
 */
export class UnsentKeys {
  private readonly held = new Set<string>();

  /** A key went down, or repeated, while input was closed. */
  add(e: KeyLike): void {
    this.held.add(idOf(e));
  }

  /** Whether this keydown, now that input is open, must still stay local. */
  blocks(e: KeyLike): boolean {
    if (this.held.size === 0) return false;
    const id = idOf(e);
    // Not a repeat: the key was released, even if its key-up went elsewhere.
    if (!e.repeat) this.held.delete(id);
    for (const [name, flag] of MODIFIERS) {
      if (!e[flag]) for (const side of ['Left', 'Right']) this.held.delete(name + side);
    }
    if (this.held.has(id)) return true;
    // A chord with a modifier the remote never got; the whole chord waits.
    if (isModifier(id) || ![...this.held].some(isModifier)) return false;
    this.held.add(id);
    return true;
  }

  /** A key was released. True when its press was never sent. */
  release(e: Pick<KeyLike, 'code' | 'key'>): boolean {
    return this.held.delete(idOf(e));
  }
}
