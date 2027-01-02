import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import HelpPanel from '@/components/help/HelpPanel';
import { usePermissions } from '@/lib/permissions';
import { useAiStore } from '@/stores/aiStore';
import { useTicketSessionStore } from '@/stores/ticketSessionStore';
import { releaseDock, useDockStore, type DockTool } from '@/stores/dockStore';
import { useHelpStore } from '@/stores/helpStore';
import { focusLost } from '@/components/shared/overlayFocus';
import { ErrorState, LoadingState } from '@/components/shared/states';
import { useLoadedCode } from '@/lib/useLoadedCode';
import { useOnWindowReturn } from '@/hooks/useOnWindowReturn';
import { DOCK_FOCUS_EVENT, requestDockFocus } from './dockFocus';
import { RIGHT_DOCK_BACKDROP_CLASS, RIGHT_DOCK_PANEL_CLASS } from './rightDockPanel';
// Islands hydrate independently: without it the name of the dock is a raw key.
import '../../lib/i18n';

const NAME_KEYS = {
  ai: 'ai:aiChatSidebar.title',
  help: 'common:layout.header.help',
  ticketReply: 'common:layout.header.ticketReply',
} as const satisfies Record<DockTool, string>;

// Most pages are left without a look at the chat.
const loadChat = () => import('@/components/ai/AiChatSidebar').then((file) => {
  // A question asked before this is the dock's to answer, see below. The chat would take the focus for it with
  // its first drawing, also from a person who went on.
  useAiStore.setState({ composerFocusRequest: 0 });
  return file.default;
});
const loadReplyTool = () => import('@/components/tickets/TicketReplyTool').then((file) => file.default);

// Small, and its docs wait for the first look by themselves.
const HELP = { code: HelpPanel as ComponentType, failed: false, retry: () => {} };

/** The buttons in the header that show and hide a tool, marked in `Header.tsx`. They stay from page to page. */
const TOGGLE = 'header [data-dock-toggle]';
/** On a phone Breeze AI and Help are entries of the account menu: without a carried reply the header has none of those buttons. */
const ACCOUNT_MENU = 'header [data-testid="account-menu-button"]';
/** A tool marks what it is there to type into. One without a mark takes the focus as a whole. */
const FIELD = ['textarea', 'input'].map((tag) => `[data-dock-field] ${tag}:not(:disabled)`).join(',');

export default function DockShell() {
  const { t } = useTranslation(['common', 'ai']);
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
  const allSlots: Array<{ id: DockTool; allowed: boolean; isOpen: boolean; close: () => void }> = [
    { id: 'ai', allowed: canUseAi, isOpen: aiOpen, close: closeAi },
    { id: 'help', allowed: true, isOpen: helpOpen, close: closeHelp },
    {
      id: 'ticketReply', allowed: carried !== null,
      isOpen: active === 'ticketReply' && carried !== null && pageTicketId === null,
      close: () => releaseDock('ticketReply'),
    },
  ];
  const slots = allSlots.filter((slot) => slot.allowed);
  const openSlots = slots.filter((slot) => slot.isOpen);
  // A store may have opened without claiming the dock.
  const shown = openSlots.find((slot) => slot.id === active)
    ?? (openSlots.length === 1 ? openSlots[0] : undefined);
  const open = !!shown;
  const close = shown?.close;
  const code = {
    ai: useLoadedCode<ComponentType>(loadChat, shown?.id === 'ai'),
    help: HELP,
    // With the ticket, not with the first look: its first read is what the number of new replies in the header counts from.
    ticketReply: useLoadedCode<ComponentType>(loadReplyTool, carried !== null),
  };
  const contentIsThere = !!shown && code[shown.id].code !== null;
  // Closed, the frame slides out over 300ms: the tool that was shown stays
  // visible until then, as each panel kept its content on main.
  const lastShownId = useRef<DockTool | undefined>(undefined);
  if (shown) lastShownId.current = shown.id;
  const visibleId = shown?.id ?? lastShownId.current;

  // The chat hears its own shortcut, once it is there.
  const chatHears = code.ai.code !== null;
  useEffect(() => {
    if (!canUseAi || chatHears) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key?.toLowerCase() !== 'a') return;
      event.preventDefault();
      useAiStore.getState().toggle();
      // On a page that holds the chat itself, its own field has the focus.
      if (useAiStore.getState().isOpen) requestDockFocus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canUseAi, chatHears]);
  // The chat also looks again at a waiting approval, which can be decided in another window (#9431).
  // The Wisp pages draw the same card without the chat.
  useOnWindowReturn(() => {
    if (canUseAi && !chatHears) useAiStore.getState().recheckPendingApproval();
  });
  // A reply tool that did not arrive with its ticket is loaded again when it is opened.
  const { failed: noReplyTool, retry: loadReplyToolAgain } = code.ticketReply;
  const replyShown = shown?.id === 'ticketReply';
  const replyWasShown = useRef(false);
  useEffect(() => {
    if (replyShown && !replyWasShown.current && noReplyTool) loadReplyToolAgain();
    replyWasShown.current = replyShown;
  }, [replyShown, noReplyTool, loadReplyToolAgain]);

  // 'waiting': the focus is on the dock until the code of the tool is there and the chat's field can take it.
  const wantsFocus = useRef<'now' | 'waiting' | null>(null);
  const [focusRequests, setFocusRequests] = useState(0);
  const pressedToggle = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onRequest = () => {
      wantsFocus.current = 'now';
      setFocusRequests((count) => count + 1);
    };
    // Safari does not focus a button that is clicked: what was pressed says it.
    const onClick = (event: MouseEvent) => {
      pressedToggle.current = event.target instanceof Element ? event.target.closest<HTMLElement>(TOGGLE) : null;
    };
    window.addEventListener(DOCK_FOCUS_EVENT, onRequest);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener(DOCK_FOCUS_EVENT, onRequest);
      document.removeEventListener('click', onClick, true);
    };
  }, []);

  // A page that opens the chat with a question asks for its field. Until the chat is there the dock waits for it.
  // The request stays in the store: the drawer of a Wisp page, in an island of its own, closes when it changes.
  const composerRequests = useAiStore((state) => state.composerFocusRequest);
  useEffect(() => {
    // On a page that holds the chat itself the dock can show another tool.
    if (!chatHears && composerRequests && useAiStore.getState().isOpen) requestDockFocus();
  }, [chatHears, composerRequests]);

  useLayoutEffect(() => {
    const nowhere = !document.activeElement || document.activeElement === document.body;
    const element = nowhere ? pressedToggle.current : document.activeElement;
    pressedToggle.current = null;
    const inDock = !!element && !!frame.current?.contains(element);
    if (!shown?.id) {
      // However it was closed, the focus does not stay in what is now inert.
      if (lastShownId.current && (inDock || nowhere)) {
        const back = opener.current?.isConnected
          ? opener.current
          : document.querySelector<HTMLElement>(TOGGLE) ?? document.querySelector<HTMLElement>(ACCOUNT_MENU);
        back?.focus({ preventScroll: true });
      }
      opener.current = null;
      return;
    }
    // <main> holds the focus only for a moment, as the target of a link to it: it opened nothing.
    if (element instanceof HTMLElement && !inDock && !element.matches('main')) {
      opener.current = element;
    }
    // Help opens only when somebody asks for it. The chat also opens by itself
    // or with a question from a page, and the person goes on there.
    if (shown.id === 'help' || inDock || element?.matches(TOGGLE)) wantsFocus.current = 'now';
  }, [shown?.id]);

  const aiLoading = useAiStore((state) => state.isLoading);
  // While it loads (the first message, a switch to Wisp) the chat disables its
  // field, which drops the focus: the dock holds it until the field is back.
  useLayoutEffect(() => {
    const element = document.activeElement;
    if (!aiLoading || !element?.matches(':disabled') || !frame.current?.contains(element)) return;
    wantsFocus.current = 'waiting';
    frame.current.focus({ preventScroll: true });
  }, [aiLoading]);
  useEffect(() => {
    const panel = frame.current;
    if (!wantsFocus.current) return;
    const wentOn = wantsFocus.current === 'waiting' && document.activeElement !== panel && !focusLost();
    wantsFocus.current = null;
    if (!panel || !shown?.id || wentOn) return;
    // Read from the store: opening the chat can have started to read a
    // conversation in this very commit, and that disables the field.
    const { isLoading, showHistory } = useAiStore.getState();
    const waiting = !contentIsThere || (shown.id === 'ai' && isLoading && !showHistory);
    const field = waiting ? null : panel.querySelector(':scope > :not([hidden])')?.querySelector<HTMLElement>(FIELD);
    if (waiting) wantsFocus.current = 'waiting';
    // The dock still slides in: without preventScroll the browser scrolls after it.
    (field ?? panel).focus({ preventScroll: true });
  }, [focusRequests, shown?.id, contentIsThere, aiLoading]);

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

  const retry = (id: DockTool) => {
    // The button goes now: the dock holds the focus until the tool can take it.
    wantsFocus.current = 'waiting';
    frame.current?.focus({ preventScroll: true });
    code[id].retry();
  };

  return (
    <>
      <div
        ref={frame}
        data-testid="right-dock"
        role="complementary"
        aria-label={visibleId && t(/* i18n-dynamic */ NAME_KEYS[visibleId])}
        tabIndex={-1}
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
        className={`${RIGHT_DOCK_PANEL_CLASS} focus:outline-hidden ${open ? 'translate-x-0 shadow-2xl' : 'translate-x-full pointer-events-none'}`}
      >
        {slots.map(({ id }) => {
          const { code: Content, failed } = code[id];
          return (
            <div
              key={id}
              data-testid={`right-dock-slot-${id}`}
              hidden={visibleId !== id}
              className={visibleId === id ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
            >
              {Content && <Content />}
              {!Content && visibleId === id && (
                <NotThereYet
                  name={t(/* i18n-dynamic */ NAME_KEYS[id])}
                  failed={failed}
                  onRetry={() => retry(id)}
                  onClose={dismiss}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Backdrop overlay when open on small screens */}
      {open && (
        <div data-testid="right-dock-backdrop" className={RIGHT_DOCK_BACKDROP_CLASS} onClick={dismiss} />
      )}
    </>
  );
}

/** In the place of a tool while its code is on its way, and when it did not arrive. It can be closed: on a phone the dock covers the page. */
function NotThereYet({ name, failed, onRetry, onClose }: { name: string; failed: boolean; onRetry: () => void; onClose: () => void }) {
  const { t } = useTranslation('common');
  return (
    <>
      <div className="flex items-center justify-between border-b px-4 py-3">
        <span className="text-sm font-semibold text-foreground">{name}</span>
        <button
          type="button"
          data-testid="right-dock-close"
          onClick={onClose}
          aria-label={t('actions.close')}
          title={t('actions.close')}
          className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="p-4">
        {failed ? (
          <ErrorState
            testId="right-dock-load-error"
            title={t('stateParts.code.loadFailed', { name })}
            hint={t('stateParts.code.loadFailedHint')}
            onRetry={onRetry}
          />
        ) : <LoadingState layout="block" testId="right-dock-loading" />}
      </div>
    </>
  );
}
