import { useRef, useState } from 'react';

type Block = Record<string, unknown>;

/** The edits of a settings section: only fields that change, `null` to drop one. */
export type SettingsPatch<T> = {
  [K in keyof T]?: (NonNullable<T[K]> extends unknown[] ? T[K] : NonNullable<T[K]> extends object ? SettingsPatch<NonNullable<T[K]>> : T[K]) | null;
};

const isBlock = (value: unknown): value is Block =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** `top` over `base`, block by block; `null` and `undefined` show the base. */
function layer(base: Block, top: Block): Block {
  const out: Block = { ...base };
  for (const [key, value] of Object.entries(top)) {
    if (value === null || value === undefined) continue;
    out[key] = isBlock(value) ? layer(isBlock(base[key]) ? base[key] : {}, value) : value;
  }
  return out;
}

/** What is stored once `draft` is saved: `null` drops the stored value. */
function apply(stored: Block, draft: Block): Block {
  const out: Block = { ...stored };
  for (const [key, value] of Object.entries(draft)) {
    if (value === null) delete out[key];
    else out[key] = isBlock(value) ? apply(isBlock(stored[key]) ? stored[key] : {}, value) : value;
  }
  return out;
}

/** Adds a change to the draft. A dropped block that is edited again starts from its defaults. */
function addChange(draft: Block, change: Block, defaults: Block): Block {
  const out: Block = { ...draft };
  for (const [key, value] of Object.entries(change)) {
    if (!isBlock(value)) {
      out[key] = value;
      continue;
    }
    const base = isBlock(defaults[key]) ? defaults[key] : {};
    const current = draft[key];
    out[key] = current === null ? layer(base, value) : addChange(isBlock(current) ? current : {}, value, base);
  }
  return out;
}

/** The patch for a draft: a block that is edited is stored as it is shown, defaults of missing fields included. */
function complete(draft: Block, stored: Block, defaults: Block): Block {
  const out: Block = {};
  for (const [key, value] of Object.entries(draft)) {
    if (!isBlock(value)) {
      out[key] = value;
      continue;
    }
    const storedBlock = isBlock(stored[key]) ? stored[key] : {};
    const base = isBlock(defaults[key]) ? defaults[key] : {};
    const missing = Object.fromEntries(Object.entries(base).filter(([field]) => !(field in storedBlock) && !(field in value)));
    out[key] = { ...missing, ...complete(value, storedBlock, base) };
  }
  return out;
}

/** The draft without what was sent, unless it was edited again since. */
function withoutSent(draft: Block, sent: Block): Block {
  const out: Block = {};
  for (const [key, value] of Object.entries(draft)) {
    if (!(key in sent)) out[key] = value;
    else if (isBlock(value) && isBlock(sent[key])) {
      const rest = withoutSent(value, sent[key]);
      if (Object.keys(rest).length > 0) out[key] = rest;
    } else if (!same(value, sent[key])) out[key] = value;
  }
  return out;
}

/**
 * The form state of one settings section. It holds only what the user edited:
 * every other field shows the stored value of the latest read, and a save sends
 * the edits alone. An edit made while a save runs stays an edit.
 */
export function useSettingsDraft<T extends object>(stored: T | undefined, defaults: T, onDirty?: () => void, initial: SettingsPatch<T> = {}) {
  const [draft, setDraft] = useState<Block>(initial as Block);
  const latest = useRef(draft);
  const write = (next: Block) => {
    latest.current = next;
    setDraft(next);
  };
  const storedBlock = (stored ?? {}) as Block;
  const defaultBlock = defaults as Block;

  return {
    draft: draft as SettingsPatch<T>,
    shown: layer(defaultBlock, apply(storedBlock, draft)) as T,
    hasEdits: Object.keys(draft).length > 0,
    edit: (change: SettingsPatch<T>) => {
      write(addChange(latest.current, change as Block, defaultBlock));
      onDirty?.();
    },
    /** `false` when there was nothing to save or it was not stored. */
    save: async (send: (patch: SettingsPatch<T>) => Promise<boolean | void> | boolean | void): Promise<boolean> => {
      const sent = latest.current;
      if (Object.keys(sent).length === 0) return false;
      if (await send(complete(sent, storedBlock, defaultBlock) as SettingsPatch<T>) === false) return false;
      write(withoutSent(latest.current, sent));
      return true;
    },
  };
}
