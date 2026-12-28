import type { ToolSourceToolDto } from './api';

/** A tool the assistant can never actually call: removed upstream, or carrying
 *  a name the resolver refuses (`name_not_addressable`, written by discovery).
 *  Enabling it would be a switch that silently does nothing. */
export function isUnusable(tool: ToolSourceToolDto): boolean {
  return tool.removedAt !== null || tool.lastError === 'name_not_addressable';
}
