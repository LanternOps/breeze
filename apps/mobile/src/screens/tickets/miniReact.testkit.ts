/**
 * Just enough React to run a screen in the node-only tests (see
 * vitest.config.ts): state, refs, effects with dependencies and cleanup, and
 * nested function components. Test code only; the app never imports it.
 *
 * In a suite:
 *   vi.mock('react', async (original) => ({
 *     ...(await original<object>()),
 *     ...(await import('./miniReact.testkit')).reactHooks,
 *   }));
 */
type Props = Record<string, any>;
export interface Node {
  type: unknown;
  props: Props;
}
interface Slot {
  value?: any;
  deps?: readonly unknown[];
  cleanup?: (() => void) | void;
}

let fibers = new Map<string, Slot[]>();
let hooks: Slot[] = [];
let cursor = 0;
let dirty = false;
let pendingEffects: (() => void)[] = [];
let root: Node | null = null;
let nodes: Node[] = [];

const changed = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean =>
  a === undefined || b === undefined || a.some((value, i) => !Object.is(value, b[i]));
function slot(): { at: Slot; fresh: boolean } {
  const fresh = hooks[cursor] === undefined;
  const at = (hooks[cursor] ??= {});
  cursor += 1;
  return { at, fresh };
}
function memo<T>(make: () => T, deps?: readonly unknown[]): T {
  const { at, fresh } = slot();
  if (fresh || changed(at.deps, deps)) at.value = make();
  at.deps = deps;
  return at.value as T;
}
function effect(run: () => (() => void) | void, deps?: readonly unknown[]): void {
  const { at, fresh } = slot();
  if (!fresh && !changed(at.deps, deps)) return;
  at.deps = deps;
  pendingEffects.push(() => {
    at.cleanup?.();
    at.cleanup = run();
  });
}

export const reactHooks = {
  useState(initial: unknown) {
    const { at, fresh } = slot();
    if (fresh) at.value = typeof initial === 'function' ? initial() : initial;
    const set = (next: unknown) => {
      const value = typeof next === 'function' ? next(at.value) : next;
      if (!Object.is(value, at.value)) dirty = true;
      at.value = value;
    };
    return [at.value, set];
  },
  useRef: (current: unknown) => memo(() => ({ current }), []),
  useMemo: memo,
  useCallback: (fn: unknown, deps?: readonly unknown[]) => memo(() => fn, deps),
  useEffect: effect,
  useLayoutEffect: effect,
  useEffectEvent(fn: (...args: unknown[]) => unknown) {
    const { at, fresh } = slot();
    at.value = fn;
    if (fresh) at.deps = [(...args: unknown[]) => at.value(...args)];
    return at.deps![0];
  },
};

/** What the last touch on a host element's ref was, e.g. `TextInput.focus`. */
export const refCalls: string[] = [];

function walk(node: unknown, path: string, seen: Set<string>): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => walk(child, `${path}/${(child as { key?: string } | null)?.key ?? i}`, seen));
    return;
  }
  if (typeof node !== 'object' || node === null || !('props' in node)) return;
  const el = node as Node & { key?: string | null };
  nodes.push(el);
  const at = `${path}>${el.key ?? ''}`;
  if (typeof el.type !== 'function') {
    const ref = el.props.ref as { current: unknown } | undefined;
    if (ref && ref.current === null) {
      ref.current = new Proxy({}, { get: (_t, name) => () => refCalls.push(`${String(el.type)}.${String(name)}`) });
    }
    walk(el.props.children, at, seen);
    return;
  }
  const id = `${at}:${el.type.name}`;
  seen.add(id);
  if (!fibers.has(id)) fibers.set(id, []);
  hooks = fibers.get(id)!;
  cursor = 0;
  walk((el.type as (props: Props) => unknown)(el.props), id, seen);
}

/** Draws until nothing changes any more. Call it after anything that sets state. */
export function draw(): void {
  for (let pass = 0; pass < 50; pass += 1) {
    if (root === null) return;
    dirty = false;
    nodes = [];
    pendingEffects = [];
    const seen = new Set<string>();
    walk(root, '', seen);
    for (const [id, slots] of [...fibers]) {
      if (seen.has(id)) continue;
      fibers.delete(id);
      slots.forEach((entry) => entry.cleanup?.());
    }
    for (const run of pendingEffects) run();
    if (!dirty) return;
  }
  throw new Error('the component never settles');
}

export function mount(type: unknown, props: Props = {}): void {
  root = { type, props };
  draw();
}
export function unmount(): void {
  root = null;
  for (const slots of fibers.values()) slots.forEach((entry) => entry.cleanup?.());
  fibers = new Map();
  nodes = [];
}

/** Lets promises settle, then draws again. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    draw();
  }
}

export const all = (): readonly Node[] => nodes;
const plain = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(plain).join('')
    : typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : '';
/** Every text on the screen, one entry for each Text element. */
export const texts = (): string[] =>
  nodes.filter((n) => n.type === 'Text').map((n) => plain(n.props.children));
export const byLabel = (label: string): Node | undefined =>
  nodes.find((n) => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const textIn = (node: unknown): string =>
  Array.isArray(node)
    ? node.map(textIn).join('')
    : typeof node === 'object' && node !== null && 'props' in node
      ? textIn((node as Node).props.children)
      : plain(node);
/** The button with this visible text. */
export const button = (text: string): Node | undefined =>
  nodes.find((n) => n.type === 'Pressable' && textIn(n.props.children) === text);
/** A tap: like the phone, it does nothing on a disabled or missing button. */
export async function tap(text: string): Promise<void> {
  const found = button(text);
  if (found === undefined) throw new Error(`no button "${text}"; on screen: ${texts().join(' | ')}`);
  if (!found.props.disabled) found.props.onPress();
  draw();
  await settle();
}
