import { create } from 'zustand';

export type DockTool = 'ai' | 'help' | 'ticketReply';
type DockHandlers = { close: () => void };

export const useDockStore = create<{ active: DockTool | null }>(() => ({ active: null }));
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
