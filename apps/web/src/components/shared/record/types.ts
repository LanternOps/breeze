/**
 * Types of the shared record layout (docs/superpowers/specs/web-ui/
 * 2026-12-19-shared-filter-bar-record-layout-states-spec.md, section 3).
 */
import type { ReactNode } from 'react';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import type { BreadcrumbItem } from '../../layout/Breadcrumbs';
import type { StatusPillRole } from '../../billing/shared/statusPillRoles';
import type { EntityKind } from '../EntityLink';
import type { ObjectAction } from '../list/types';
import type { OverflowTab } from '../OverflowTabs';
import type { LoadFailureKind } from '../states/loadError';

/** Why the record's own read failed. A `LoadError` of the state parts fits. */
export interface RecordLoadError {
  kind: LoadFailureKind;
  /** The server's own message, for `error` and `timeout`. */
  message?: string;
  /** False when the same request would fail again (a 400). Absent: an `error` or `timeout` can be retried. */
  retryable?: boolean;
}

export interface RecordContext<T> {
  /** UX only: the server decides. False while the viewer's permissions are not known yet. */
  can(resource: PermissionResource, action: PermissionAction): boolean;
  /** Puts a saved answer in place of the record, with no loading state. A read under way is dropped: it predates the save. */
  setRecord(next: T): void;
  /** Reads the record again. `silent` keeps it on screen meanwhile, and when the read fails without an answer. */
  reload(opts?: { silent?: boolean }): Promise<void>;
  /** Selects a tab, as a click on it does. */
  openTab(id: string): void;
}

/** What the header knows beyond the tabs: which one is selected. */
export interface RecordHeaderContext<T> extends RecordContext<T> {
  activeTab: string | undefined;
}

/** The words of the dialog the shell opens. What is left out: the action as title and button, "cannot be undone" as message. */
export interface RecordConfirmation {
  title?: string;
  message?: ReactNode;
  confirmLabel?: string;
}

/**
 * Whether the action is confirmed, and by whom. `confirm` alone decides it, never
 * `tone`: an action with `confirm` always says who asks, the shell in these words
 * or, with `'own'`, the dialog that its `run` opens.
 */
export type RecordActionConfirm =
  | { confirm?: 'none'; confirmation?: never; tone?: 'default' }
  /** For what cannot be undone. Drawn last and in red, unless `tone` is `default` (archive, deactivate). */
  | { confirm: 'destructive'; confirmation: RecordConfirmation | 'own'; tone?: 'default' | 'destructive' }
  /** For what can be undone but has consequences: the dialog says which. */
  | { confirm: 'warning'; confirmation: (RecordConfirmation & { message: ReactNode }) | 'own'; tone?: 'default' | 'destructive' };

/** An action of the object's registry (through `recordAction`), or one the page writes. */
export type RecordAction<T> = Omit<ObjectAction<T, never>, 'run' | 'confirm' | 'href' | 'hint'> & {
  /** Defaults to `<testId>-action-<id>`. */
  testId?: string;
  /** What it does, one line under its label in the menu. While it is blocked the reason stands there instead. */
  hint?: string;
  /** It, or an action it has to wait for, is under way, as the page knows: the button in front says so, and neither it nor the menu starts it again. */
  busy?: boolean;
  /** The button in front is described by the scope line too, while that shows ("Work in this organization"). */
  describedByScopeLine?: boolean;
} & RecordActionConfirm &
  (
    | { run: ObjectAction<T, never>['run']; href?: string }
    /** The action is a link; `run`, when given, runs as it is followed. */
    | { href: string; run?: ObjectAction<T, never>['run'] }
  );

/** The parts of the header whose test id a page can set. */
export type RecordHeaderSlot =
  | 'breadcrumbLink' | 'header' | 'title' | 'identity' | 'scope' | 'scopeBadge' | 'orgLink' | 'scopeLine' | 'facts' | 'banners' | 'actions' | 'more';

/** The line that says the header shows another organization than the record's. */
export interface RecordScopeLine {
  /** Whether it shows, when the page knows better than the shell (never in the view of all organizations). */
  show?: boolean;
  /** In place of the shell's sentence. */
  text?: string;
  /** The way to the record's organization. A page with a draft that a switch would drop leaves it out. */
  action?: { label: string; run(): void; testId?: string };
}

export interface RecordHeaderSpec<T> {
  title: string;
  heading?: {
    /** The `h1`'s id; focus can be sent to it. */
    id?: string;
    muted?: boolean;
    /**
     * For titles as long as a hostname: at most two lines, one from `md` up, with
     * the whole title on hover. Below `md` the status goes under it.
     */
    clamp?: boolean;
    /** A smaller title below `sm`, for a header that must stay low on a phone. */
    compact?: boolean;
    /** Beside the title: the button that starts an edit. */
    edit?: ReactNode;
    /** In place of the title and `edit` while it is edited. */
    field?: ReactNode;
  };
  /** What a technician copies: hostname, ticket number, slug. `testId` is on the value. */
  identity?: Array<{ label: string; value: string; mono?: boolean; testId?: string }>;
  /** Left out for an object with no lifecycle, and when it has nothing to say. */
  status?: { label: string; role: StatusPillRole; testId?: string; className?: string; title?: string };
  /** Whose record this is. Without `orgName` the name comes from the organization store. */
  scope: { orgId: string | null; orgName?: string; siteId?: string; siteName?: string; partnerWide?: boolean; line?: RecordScopeLine };
  /** Chips under the title. */
  facts?: ReactNode[];
  /** A state of the object (archived, isolated), not of the page. */
  banners?: ReactNode[];
  actions: RecordAction<T>[];
  /** Beside the actions, for what is not an action (a save status, the triage selects of a ticket). */
  aside?: ReactNode;
  /**
   * Test ids the page had before; the others are `<testId>-<slot>`. `breadcrumbLink`,
   * the last link before the record's own name, has one only when it is set here.
   */
  testIds?: Partial<Record<RecordHeaderSlot, string>>;
}

export interface RecordTab<T> extends OverflowTab {
  /** Any one of these opens the tab; without one it is absent and never mounted. Absent or empty: no extra grant. */
  permission?: ReadonlyArray<{ resource: PermissionResource; action: PermissionAction }>;
  /**
   * The unprefixed hash keys that mean something on this tab only (`from`, `to`):
   * they leave the hash with it. A hosted list's keys need no mention, they carry its prefix.
   */
  hashKeys?: readonly string[];
  /**
   * Its panel is there as long as the tab is, hidden while another one is open: for
   * an editor whose typed text, and whose saves under way, a switch must not end.
   */
  keepMounted?: boolean;
  render(record: T, ctx: RecordContext<T>): ReactNode;
}

export type RecordStatus = 'loading' | 'ready' | RecordLoadError;

/** The record and the state of its read: what `useRecordSource` gives, or a page that owns its data. */
export interface RecordSource<T> {
  record: T | null;
  status: RecordStatus;
  /** A background refresh failed: the record stays, and the page says so. */
  refreshFailed?: boolean;
  /** Retry and `ctx.reload`. Without it there is no Retry. */
  reload?(opts?: { silent?: boolean }): Promise<void>;
  /** `ctx.setRecord`. */
  setRecord?(next: T): void;
}

/**
 * What the page knows about a record that was not found: a detail inside the
 * state, or a card in its place. `hasHeading` when the card draws the page's
 * first-level heading; otherwise the layout keeps its own.
 */
export type NotFoundAnswer = ReactNode | { card: ReactNode; hasHeading?: boolean };

export interface RecordTabsContent<T> {
  /** Overview first: it is what an unknown tab falls back to. */
  tabs(record: T, ctx: RecordContext<T>): RecordTab<T>[];
  /**
   * Claims a hash whose first segment is not a tab (`step-3`) by naming the tab
   * that shows it. What nothing claims becomes Overview. Gets the hash without `#`.
   */
  resolveTab?(hash: string): string | undefined;
  /** Prefix of the tabs' ids and test ids, for a page that had others; `''` gives `tab-<id>`. Defaults to `<testId>-tab-`. */
  tabIdPrefix?: string;
  tabStripTestId?: string;
  /** A click on the open tab clears its selection (`/row-1`) and its `hashKeys`, as the way back to the whole tab. */
  clearSelectionOnReselect?: boolean;
  body?: never;
}

export interface RecordBodyContent<T> {
  /** The shell then leaves the hash alone; `activeTab` and `onTabChange` serve the header's context. */
  body(record: T, ctx: RecordContext<T>): ReactNode;
  tabs?: never;
  resolveTab?: never;
  tabIdPrefix?: never;
  tabStripTestId?: never;
  clearSelectionOnReselect?: never;
}

/** The tab strip, or a body of the page's own (the ticket's panes, the policy's rail). */
export type RecordPageContent<T> = RecordTabsContent<T> | RecordBodyContent<T>;

export interface RecordPageBase<T> {
  kind: EntityKind;
  id: string;
  /** The kind of record in the singular, translated, as it stands inside a sentence ("site"). */
  object: string;
  /** The list the record belongs to, offered when the record cannot be shown. */
  home: { href: string; label: string };
  header(record: T, ctx: RecordHeaderContext<T>): RecordHeaderSpec<T>;
  breadcrumbs(record: T): BreadcrumbItem[];
  /** What a record the server did not find may still say (archived, merged). */
  notFoundDetail?(id: string): Promise<NotFoundAnswer | null>;
  /** Anchors the assistant to the record, and names it in the browser tab. */
  context?(record: T): { orgId: string | null; label: string };
  /** Page copy in place of the general sentences. */
  copy?: { forbidden?: string; errorTitle?: string };
  className?: string;
  /** Classes around header and content, in place of `space-y-6` (panes that fill the height). */
  contentClassName?: string;
  /** Added around the breadcrumbs and the header. */
  headerClassName?: string;
  /**
   * For a long document: header and tabs stay in view while it scrolls, drawn
   * without the card to stay low, and another tab starts at its top.
   */
  pinned?: boolean;
  testId: string;
}

export type RecordPageProps<T> = RecordPageBase<T> &
  RecordPageContent<T> &
  (
    | {
        /**
         * Rejects with a `RecordLoadError`, or with any error `loadErrorFromThrown` reads.
         * `signal` aborts when the read is no longer wanted, and after 30 seconds.
         */
        load(id: string, signal: AbortSignal): Promise<T>;
      }
    | (RecordSource<T> & {
        /** The page owns the selected tab: the hash is left alone. */
        activeTab?: string;
        onTabChange?(id: string): void;
      })
  );
