import { create } from 'zustand';

export type DockTool = 'ai' | 'help' | 'ticketReply';
type DockHandlers = { close: () => void };

/**
 * `active`: the tool that claimed the dock last. `shown`: the tool that is on
 * screen, null while the dock is closed. They differ, because a tool can hold
 * the claim and not be shown (Ticket reply beside an open ticket). `DockShell`
 * alone writes `shown`; a page that makes room for the dock reads it.
 */
export const useDockStore = create<{ active: DockTool | null; shown: DockTool | null }>(() => ({ active: null, shown: null }));
const tools = new Map<DockTool, DockHandlers>();

export function registerDockTool(tool: DockTool, handlers: DockHandlers): () => void {
  tools.set(tool, handlers);
  return () => {
    if (tools.get(tool) === handlers) tools.delete(tool);
  };
}

export function claimDock(tool: DockTool): void {
  for (const [other, handlers] of tools) {
    if (other === tool) continue;
    try {
      handlers.close();
    } catch (err) {
      // One tool failing to close must not keep the claimant out of the dock.
      console.error(`[dockStore] Failed to close ${other}:`, err);
    }
  }
  useDockStore.setState({ active: tool });
}

export function releaseDock(tool: DockTool): void {
  if (useDockStore.getState().active === tool) useDockStore.setState({ active: null });
}
