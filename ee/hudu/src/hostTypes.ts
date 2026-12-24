import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { ExtensionRuntimeContext } from '@breeze/extension-sdk';

export type { BreezeExtensionV1, ExtensionRegistrar, ExtensionRuntimeContext } from '@breeze/extension-sdk';

export type HuduDatabase = PostgresJsDatabase;
