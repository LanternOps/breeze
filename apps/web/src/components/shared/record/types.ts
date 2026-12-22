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

/** An action of the object's registry (`record` surface), or one the page writes. */
export type RecordAction<T> = Omit<ObjectAction<T, never>, 'run'> & {
  /** Overrides what `confirm` says: `destructive` is for what cannot be undone, not for archiving. */
  tone?: 'default' | 'destructive';
  /**
   * A destructive action is confirmed by the header. These are the words of that
   * dialog; `'own'` = the action opens its own `ConfirmDialog`.
   */
  confirmation?: { title: string; message: ReactNode; confirmLabel?: string } | 'own';
  /** Defaults to `<testId>-action-<id>`. */
  testId?: string;
} & (
    | { run: ObjectAction<T, never>['run']; href?: string }
    /** The action is a link; `run`, when given, runs as it is followed. */
    | { href: string; run?: ObjectAction<T, never>['run'] }
  );

export interface RecordHeaderSpec<T> {
  title: string;
  /** What a technician copies: hostname, ticket number, slug. */
  identity?: Array<{ label: string; value: string; mono?: boolean }>;
  /** Left out for an object with no lifecycle, and when it has nothing to say. */
  status?: { label: string; role: StatusPillRole };
  /** Whose record this is. Without `orgName` the name comes from the organization store. */
  scope: { orgId: string | null; orgName?: string; siteId?: string; siteName?: string; partnerWide?: boolean };
  /** Chips under the title. */
  facts?: ReactNode[];
  /** A state of the object (archived, isolated), not of the page. */
  banners?: ReactNode[];
  actions: RecordAction<T>[];
  /** Beside the actions, for what is not an action (a save status). */
  aside?: ReactNode;
}

export interface RecordTab<T> extends OverflowTab {
  /** Any one of these opens the tab; without one it is absent and never mounted. Absent or empty: no extra grant. */
  permission?: ReadonlyArray<{ resource: PermissionResource; action: PermissionAction }>;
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

export interface RecordPageBase<T> {
  kind: EntityKind;
  id: string;
  /** The kind of record in the singular, translated, as it stands inside a sentence ("site"). */
  object: string;
  /** The list the record belongs to, offered when the record cannot be shown. */
  home: { href: string; label: string };
  header(record: T, ctx: RecordHeaderContext<T>): RecordHeaderSpec<T>;
  /** Overview first: it is what an unknown tab falls back to. */
  tabs(record: T, ctx: RecordContext<T>): RecordTab<T>[];
  breadcrumbs(record: T): BreadcrumbItem[];
  /** What a record the server did not find may still say (archived, merged). */
  notFoundDetail?(id: string): Promise<ReactNode | null>;
  /** Anchors the assistant to the record, and names it in the browser tab. */
  context?(record: T): { orgId: string | null; label: string };
  /**
   * Claims a hash whose first segment is not a tab (`step-3`) by naming the tab
   * that shows it. What nothing claims becomes Overview. Gets the hash without `#`.
   */
  resolveTab?(hash: string): string | undefined;
  /** Page copy in place of the general sentences. */
  copy?: { forbidden?: string; errorTitle?: string };
  className?: string;
  testId: string;
}

export type RecordPageProps<T> = RecordPageBase<T> &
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
