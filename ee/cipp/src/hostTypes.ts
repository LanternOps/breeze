import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { ExtensionRuntimeContext } from '@breeze/extension-sdk';

export type { BreezeExtensionV1, ExtensionRegistrar, ExtensionRuntimeContext } from '@breeze/extension-sdk';

export type CippDatabase = PostgresJsDatabase;

/** Minimal host seam for the CIPP extension. */
export interface CippHost {
  db: CippDatabase;
  secrets: { get(ref: string): Promise<string | undefined>; set(ref: string, value: string): Promise<void> };
  audit(event: Record<string, unknown>): void;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
}
