import { useMemo } from 'react';
import { navSections, topLevelNav } from '../../components/layout/Sidebar';
import { QUEUE_SHORTCUTS, type QueueShortcut } from '../../components/tickets/queueShortcuts';
import { isNavGateVisible } from '../navGates';
import { useNavViewer, type NavViewer } from '../navVisibility';
import { hasPermission } from '../permissions';
import { CREATE_SHORTCUTS, GO_TO_SHORTCUTS, type CreateShortcut, type GoToShortcut } from './goToShortcuts';

/**
 * Whether the menu shows this page to the person: the entry's own condition and
 * that of its section. Reads the menu's tables only when called — the Sidebar
 * imports this folder, so at load time they may not exist yet.
 */
function isInMenu(href: string, viewer: NavViewer): boolean {
  const top = topLevelNav.find((item) => item.href === href);
  if (top) return isNavGateVisible(top, viewer);
  return navSections.some((section) =>
    isNavGateVisible({ requiresModule: section.requiresModule }, viewer)
    && section.items.some((item) => item.href === href && isNavGateVisible(item, viewer)));
}

export interface OfferedShortcuts {
  goTo: readonly GoToShortcut[];
  create: readonly CreateShortcut[];
  /** The single keys of the ticket queue, for those who have the queue. Only the card reads them. */
  ticketQueue: readonly QueueShortcut[];
}

/**
 * The shortcuts this person has. The keys, their card and the on-screen hint
 * all read this one list, so none names a key that another does not have.
 * Empty of every page with a condition until the permissions are known, like
 * the menu.
 */
export function useOfferedShortcuts(): OfferedShortcuts {
  const viewer = useNavViewer();
  return useMemo(() => ({
    goTo: GO_TO_SHORTCUTS.filter(({ href }) => isInMenu(href, viewer)),
    create: CREATE_SHORTCUTS.filter(({ menuHref, requiredPermission: { resource, action } }) =>
      isInMenu(menuHref, viewer) && hasPermission(viewer.permissions, resource, action)),
    ticketQueue: isInMenu('/tickets', viewer)
      ? QUEUE_SHORTCUTS.filter(({ writes }) => !writes || hasPermission(viewer.permissions, 'tickets', 'write'))
      : [],
  }), [viewer]);
}
