import { useCallback, useEffect, useLayoutEffect, useRef, type ComponentType } from 'react';
import AiChatSidebar from '@/components/ai/AiChatSidebar';
import HelpPanel from '@/components/help/HelpPanel';
import { usePermissions } from '@/lib/permissions';
import { useAiStore } from '@/stores/aiStore';
import TicketReplyTool from '@/components/tickets/TicketReplyTool';
import { useTicketSessionStore } from '@/stores/ticketSessionStore';
import { releaseDock, useDockStore, type DockTool } from '@/stores/dockStore';
import { useHelpStore } from '@/stores/helpStore';
import { RIGHT_DOCK_BACKDROP_CLASS, RIGHT_DOCK_PANEL_CLASS } from './rightDockPanel';

export default function DockShell() {
  const frame = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const active = useDockStore((state) => state.active);
  const canUseAi = usePermissions().can('ai_sessions', 'use');
  const aiOpen = useAiStore((state) => state.isOpen);
  const helpOpen = useHelpStore((state) => state.isOpen);
  const closeAi = useAiStore((state) => state.close);
  const closeHelp = useHelpStore((state) => state.close);

  const carried = useTicketSessionStore((state) => state.carried);
  const pageTicketId = useTicketSessionStore((state) => state.pageTicketId);
  const allSlots: Array<{ id: DockTool; allowed: boolean; isOpen: boolean; close: () => void; Content: ComponentType }> = [
    { id: 'ai', allowed: canUseAi, isOpen: aiOpen, close: closeAi, Content: AiChatSidebar },
    { id: 'help', allowed: true, isOpen: helpOpen, close: closeHelp, Content: HelpPanel },
    {
      id: 'ticketReply', allowed: carried !== null,
      isOpen: active === 'ticketReply' && carried !== null && pageTicketId === null,
      close: () => releaseDock('ticketReply'), Content: TicketReplyTool,
    },
  ];
  const slots = allSlots.filter((slot) => slot.allowed);
  const openSlots = slots.filter((slot) => slot.isOpen);
  // A store may have opened without claiming the dock.
  const shown = openSlots.find((slot) => slot.id === active)
    ?? (openSlots.length === 1 ? openSlots[0] : undefined);
  const open = !!shown;
  const close = shown?.close;
  // Closed, the frame slides out over 300ms: the tool that was shown stays
  // visible until then, as each panel kept its content on main.
  const lastShownId = useRef<string | undefined>(undefined);
  if (shown) lastShownId.current = shown.id;
  const visibleId = shown?.id ?? lastShownId.current;

  useLayoutEffect(() => {
    if (!shown?.id) {
      opener.current = null;
      return;
    }
    const element = document.activeElement;
    if (element instanceof HTMLElement && !frame.current?.contains(element)) {
      opener.current = element;
    }
  }, [shown?.id]);

  // The pages that make room for the dock read it here, whichever tool it shows.
  const shownId = shown?.id ?? null;
  useLayoutEffect(() => {
    useDockStore.setState({ shown: shownId });
  }, [shownId]);
  useLayoutEffect(() => () => useDockStore.setState({ shown: null }), []);

  const dismiss = useCallback(() => {
    const target = opener.current;
    close?.();
    if (target?.isConnected) target.focus();
  }, [close]);

  // Toasts move clear of the dock's composer while it is open (#14085); the
  // geometry is in globals.css (html[data-toast-dock]).
  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    root.setAttribute('data-toast-dock', '');
    return () => root.removeAttribute('data-toast-dock');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (window.matchMedia?.('(min-width: 1024px)').matches) return;
      dismiss();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, dismiss]);

  return (
    <>
      <div
        ref={frame}
        data-testid="right-dock"
        // When collapsed the panel slides off-screen via transform but stays
        // mounted (transition:persist). `inert` + pointer-events-none make the
        // off-canvas shell truly non-interactive so it can't intercept clicks
        // meant for page content on wide layouts, and its (off-viewport) Close
        // control drops out of the focus/hit-test order (#1419).
        //
        // shadow-2xl is applied only while open (#7150): once collapsed, the
        // shell's left edge sits exactly on the viewport's right edge, and an
        // always-on shadow's blur spilled back into view as a grey band on
        // every page.
        //
        // It docks below the app header so the bell, theme and account menu
        // stay usable while it is open (#10107).
        inert={!open}
        className={`${RIGHT_DOCK_PANEL_CLASS} ${open ? 'translate-x-0 shadow-2xl' : 'translate-x-full pointer-events-none'}`}
      >
        {slots.map(({ id, Content }) => (
          <div
            key={id}
            data-testid={`right-dock-slot-${id}`}
            hidden={visibleId !== id}
            className={visibleId === id ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          >
            <Content />
          </div>
        ))}
      </div>

      {/* Backdrop overlay when open on small screens */}
      {open && (
        <div data-testid="right-dock-backdrop" className={RIGHT_DOCK_BACKDROP_CLASS} onClick={dismiss} />
      )}
    </>
  );
}
