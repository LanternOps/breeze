import type { ToolSourceToolDto } from './api';

/** A tool the assistant can never actually call: removed upstream, or carrying
 *  a name the resolver refuses (`name_not_addressable`, written by discovery).
 *  Enabling it would be a switch that silently does nothing. */
export function isUnusable(tool: ToolSourceToolDto): boolean {
  return tool.removedAt !== null || tool.lastError === 'name_not_addressable';
}

/** The `{ method, path }` of an openapi tool's operation binding, or null.
 *  Rows from before the openapi kind (or a malformed binding) have none. */
export function operationOf(tool: ToolSourceToolDto): { method: string; path: string } | null {
  const op = (tool.annotations as { operation?: unknown } | null | undefined)?.operation;
  if (!op || typeof op !== 'object') return null;
  const { method, path } = op as { method?: unknown; path?: unknown };
  if (typeof method !== 'string' || typeof path !== 'string') return null;
  return { method: method.toUpperCase(), path };
}
