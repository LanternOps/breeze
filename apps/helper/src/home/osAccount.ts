import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

/*
 * The signed-in OS account, from Rust (`get_os_account`). Display text for
 * the greeting and the computer card only; nothing is keyed on it. Read once
 * per window and shared.
 */

export interface OsAccount {
  username: string;
  /** The account's full name, when the OS has one that differs from the username. */
  realName: string | null;
  /** The first word of the real name, for "Hi {firstName}." */
  firstName: string | null;
}

const EMPTY: OsAccount = { username: '', realName: null, firstName: null };

let cached: OsAccount | null = null;
let pending: Promise<OsAccount> | null = null;

function fromWire(raw: unknown): OsAccount {
  const r = (raw ?? {}) as { username?: unknown; realName?: unknown };
  const username = typeof r.username === 'string' ? r.username : '';
  const realName = typeof r.realName === 'string' && r.realName.trim() ? r.realName.trim() : null;
  return { username, realName, firstName: realName ? firstNameOf(realName) : null };
}

/** "Dana Lopez" → "Dana"; directory-style "Lopez, Dana" → "Dana". */
function firstNameOf(realName: string): string | null {
  const comma = realName.indexOf(',');
  const given = comma >= 0 ? realName.slice(comma + 1).trim() : realName;
  return given.split(/\s+/)[0] || null;
}

function load(): Promise<OsAccount> {
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = invoke<unknown>('get_os_account')
      .then((raw) => (cached = fromWire(raw)))
      .catch((err) => {
        console.warn('[assist] could not read the OS account', err);
        // Not cached: the next mount asks again.
        pending = null;
        return EMPTY;
      });
  }
  return pending;
}

/**
 * The one name a person is greeted by (Home, Welcome, the assistant): the
 * first name from the real name, else the username, else null.
 */
export function greetingName(account: OsAccount): string | null {
  return account.firstName ?? (account.username.trim() || null);
}

/** Test seam: forget the cached account. */
export function resetOsAccountForTests(): void {
  cached = null;
  pending = null;
}

export function useOsAccount(): OsAccount {
  const [account, setAccount] = useState<OsAccount>(cached ?? EMPTY);
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    let live = true;
    void load().then((a) => {
      if (live) setAccount(a);
    });
    return () => {
      live = false;
    };
  }, []);
  return account;
}
