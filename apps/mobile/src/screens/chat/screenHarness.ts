import type { ReactElement } from 'react';

/**
 * Test support, imported by `*.test.ts` only. There is no React Native test
 * runtime here (see vitest.config.ts), so a screen is run as a plain function
 * against these hooks: state, refs, effects with their dependencies and
 * clean-up, and a new render after each change. Child components are not
 * rendered; a test reads the props the screen gives them and calls their
 * handlers, as a tap would.
 */
type Cell = { value?: unknown; deps?: readonly unknown[]; cleanup?: void | (() => void) };
type Node = ReactElement<Record<string, any>>;

let cells: Cell[] = [];
let cursor = 0;
let dirty = false;
let pendingEffects: (() => void)[] = [];
let focused: Set<() => void | (() => void)> = new Set();

const next = (): Cell => (cells[cursor] ? cells[cursor++] : (cells[cursor++] = {}));
const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

function useState(initial: unknown) {
  const cell = next();
  if (!('value' in cell)) cell.value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
  const set = (v: unknown) => {
    const value = typeof v === 'function' ? (v as (p: unknown) => unknown)(cell.value) : v;
    if (!Object.is(value, cell.value)) dirty = true;
    cell.value = value;
  };
  return [cell.value, set];
}

function useReducer(reducer: (s: unknown, a: unknown) => unknown, initial: unknown) {
  const [state, set] = useState(initial) as [unknown, (f: (s: unknown) => unknown) => void];
  return [state, (action: unknown) => set((s) => reducer(s, action))];
}

function useRef(current: unknown) {
  const cell = next();
  if (!('value' in cell)) cell.value = { current };
  return cell.value;
}

function useMemo(make: () => unknown, deps?: readonly unknown[]) {
  const cell = next();
  if (!same(cell.deps, deps)) {
    cell.value = make();
    cell.deps = deps;
  }
  return cell.value;
}

function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
  const cell = next();
  if (same(cell.deps, deps)) return;
  cell.deps = deps;
  pendingEffects.push(() => {
    cell.cleanup?.();
    cell.cleanup = effect();
  });
}

/** For `vi.mock('react', …)`. */
export const hooks = {
  useState, useReducer, useRef, useMemo, useEffect,
  useLayoutEffect: useEffect,
  useCallback: (fn: unknown, deps?: readonly unknown[]) => useMemo(() => fn, deps),
};

/** For `vi.mock('@react-navigation/native', …)`: the screen has the focus when it opens. */
export function useFocusEffect(effect: () => void | (() => void)) {
  useEffect(() => {
    focused.add(effect);
    const cleanup = effect();
    return () => {
      focused.delete(effect);
      cleanup?.();
    };
  }, [effect]);
}

/** The screen gets the focus again. */
export const refocus = () => focused.forEach((effect) => void effect());

/** For `vi.mock('react-native', …)`. */
export const appState = {
  currentState: 'active',
  listeners: new Set<(s: string) => void>(),
  addEventListener(_: string, fn: (s: string) => void) {
    appState.listeners.add(fn);
    return { remove: () => void appState.listeners.delete(fn) };
  },
  go(state: string) {
    appState.currentState = state;
    [...appState.listeners].forEach((fn) => fn(state));
  },
};

export function find(tree: unknown, match: (n: Node) => boolean): Node[] {
  if (Array.isArray(tree)) return tree.flatMap((t) => find(t, match));
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const node = tree as Node;
  return [...(match(node) ? [node] : []), ...find(node.props.children, match)];
}

/** Every text in the tree, joined. */
export function textOf(tree: unknown): string {
  if (Array.isArray(tree)) return tree.map(textOf).join('');
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  return tree && typeof tree === 'object' && 'props' in tree ? textOf((tree as Node).props.children) : '';
}

export function mount(render: () => unknown, subscribe?: (changed: () => void) => () => void) {
  cells = [];
  focused = new Set();
  pendingEffects = [];
  appState.listeners.clear();
  appState.currentState = 'active';
  let tree: unknown;
  const draw = () => {
    for (let i = 0; i < 50; i++) {
      dirty = false;
      cursor = 0;
      tree = render();
      const run = pendingEffects;
      pendingEffects = [];
      run.forEach((effect) => effect());
      if (!dirty) return;
    }
    throw new Error('The screen never settles.');
  };
  const unsubscribe = subscribe?.(() => { dirty = true; });
  draw();
  return {
    /** Let promises settle, then draw what changed. */
    async settle() {
      for (let i = 0; i < 30; i++) {
        await Promise.resolve();
        if (dirty) draw();
      }
    },
    props(type: string): Record<string, any> {
      if (dirty) draw();
      const [node] = find(tree, (n) => n.type === type);
      if (!node) throw new Error(`${type} is not on screen.`);
      return node.props;
    },
    has: (type: string) => find(tree, (n) => n.type === type).length > 0,
    find: (match: (n: Node) => boolean) => find(tree, match),
    text: () => textOf(tree),
    unmount() {
      unsubscribe?.();
      cells.forEach((c) => c.cleanup?.());
    },
  };
}
