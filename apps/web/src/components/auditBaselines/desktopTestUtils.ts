import { screen as whole, waitFor } from '@testing-library/react';

type Screen = typeof whole;
type Query = (...args: unknown[]) => HTMLElement[];

const onPhoneOnly = (element: HTMLElement) => element.closest('[data-testid="responsive-table-cards"]') !== null;

/**
 * `screen` as somebody at a desk sees it: without the phone cards of a list, which
 * stand in the document beside its table and are hidden by CSS that jsdom does not apply.
 */
export const screen = new Proxy(whole, {
  get(target, name: string) {
    const [, kind, by] = /^(getBy|getAllBy|queryBy|queryAllBy|findBy|findAllBy)(\w+)$/.exec(name) ?? [];
    if (!kind || !by) return target[name as keyof Screen];
    const get = (target as unknown as Record<string, Query>)[`getAllBy${by}`]!;
    const query = (target as unknown as Record<string, Query>)[`queryAllBy${by}`]!;
    const all = (args: unknown[]) => query(...args).filter((element) => !onPhoneOnly(element));
    const some = (args: unknown[]) => {
      const found = all(args);
      // The library's own message, with the document in it.
      if (found.length === 0) get(...args);
      if (found.length === 0) throw new Error(`${name}: found on the phone cards only`);
      return found;
    };
    const one = (found: HTMLElement[]) => {
      if (found.length > 1) throw new Error(`${name}: found ${found.length} elements`);
      return found[0] ?? null;
    };
    // The options of the query are its second argument, those of the waiting the third.
    if (kind === 'findBy') return (...args: unknown[]) => waitFor(() => one(some(args.slice(0, 2))), args[2] as object);
    if (kind === 'findAllBy') return (...args: unknown[]) => waitFor(() => some(args.slice(0, 2)), args[2] as object);
    if (kind === 'getBy') return (...args: unknown[]) => one(some(args));
    if (kind === 'getAllBy') return (...args: unknown[]) => some(args);
    // Asked to show that something is absent: then it must be absent on the cards too.
    const any = (args: unknown[]) => {
      const found = all(args);
      return found.length > 0 ? found : query(...args);
    };
    if (kind === 'queryBy') return (...args: unknown[]) => one(any(args));
    return (...args: unknown[]) => any(args);
  },
}) as Screen;
