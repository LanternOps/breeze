# Handoff: wave C1 (#14898), second round

- PR: #14999, https://github.com/LanternOps/breeze/pull/14999
- Branch: `feature/14884-shared-ui-parts/wave-14898`, base `main`, head `e51b578431`. Not merged, issue not closed. Pushed once in this round, with main merged by a merge commit.
- The first round's handoff (`handoff/cloud-14898-record-shell`) still holds for the route list. Its interface section is replaced by the block below.

## The final interface

```ts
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
export type RecordAction<T> = Omit<ObjectAction<T, never>, 'run' | 'confirm'> & {
  /** Defaults to `<testId>-action-<id>`. */
  testId?: string;
} & RecordActionConfirm &
  (
    | { run: ObjectAction<T, never>['run']; href?: string }
    /** The action is a link; `run`, when given, runs as it is followed. */
    | { href: string; run?: ObjectAction<T, never>['run'] }
  );

/** The parts of the header whose test id a page can set. */
export type RecordHeaderSlot =
  | 'header' | 'title' | 'identity' | 'scope' | 'scopeBadge' | 'orgLink' | 'scopeLine' | 'facts' | 'banners' | 'actions' | 'more';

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
    /** Beside the title: the button that starts an edit. */
    edit?: ReactNode;
    /** In place of the title and `edit` while it is edited. */
    field?: ReactNode;
  };
  /** What a technician copies: hostname, ticket number, slug. `testId` is on the value. */
  identity?: Array<{ label: string; value: string; mono?: boolean; testId?: string }>;
  /** Left out for an object with no lifecycle, and when it has nothing to say. */
  status?: { label: string; role: StatusPillRole; testId?: string };
  /** Whose record this is. Without `orgName` the name comes from the organization store. */
  scope: { orgId: string | null; orgName?: string; siteId?: string; siteName?: string; partnerWide?: boolean; line?: RecordScopeLine };
  /** Chips under the title. */
  facts?: ReactNode[];
  /** A state of the object (archived, isolated), not of the page. */
  banners?: ReactNode[];
  actions: RecordAction<T>[];
  /** Beside the actions, for what is not an action (a save status, the triage selects of a ticket). */
  aside?: ReactNode;
  /** Test ids the page had before; the others are `<testId>-<slot>`. */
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

/** What the page knows about a record that was not found: a detail inside the state, or a card in its place. */
export type NotFoundAnswer = ReactNode | { card: ReactNode };

export interface RecordTabsContent<T> {
  /** Overview first: it is what an unknown tab falls back to. */
  tabs(record: T, ctx: RecordContext<T>): RecordTab<T>[];
  /**
   * Claims a hash whose first segment is not a tab (`step-3`) by naming the tab
   * that shows it. What nothing claims becomes Overview. Gets the hash without `#`.
   */
  resolveTab?(hash: string): string | undefined;
  body?: never;
}

export interface RecordBodyContent<T> {
  /** The shell then leaves the hash alone; `activeTab` and `onTabChange` serve the header's context. */
  body(record: T, ctx: RecordContext<T>): ReactNode;
  tabs?: never;
  resolveTab?: never;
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

// --- components and functions, all exported from '@/components/shared/record' ---

export function RecordPage<T>(props: RecordPageProps<T>): JSX.Element;

export interface RecordHeaderProps<T> {
  kind: EntityKind;
  id: string;
  record: T;
  spec: RecordHeaderSpec<T>;
  breadcrumbs?: BreadcrumbItem[];
  can: RecordContext<T>['can'];
  /** Added around the breadcrumbs and the header. */
  className?: string;
  testId: string;
}

export function RecordHeader<T>(props: RecordHeaderProps<T>): JSX.Element;

export interface RecordStateProps
  extends Pick<RecordPageBase<never>, 'id' | 'object' | 'home' | 'copy' | 'notFoundDetail' | 'testId'> {
  /** `ready` with no record to show yet is drawn as loading. */
  status: RecordStatus;
  /** Without it there is no Retry. */
  onRetry?(): void;
}

export function RecordState(props: RecordStateProps): JSX.Element;

/** A registry action on the header. `confirmation` is required unless `confirm: 'none'` is given; other fields override the registry's. */
export type RecordActionOverrides<T> = Partial<Omit<ObjectAction<T, never>, 'id' | 'confirm'>> & { href?: string; testId?: string } & (
  | { confirm?: 'destructive'; confirmation: RecordConfirmation | 'own'; tone?: 'default' | 'destructive' }
  | { confirm: 'warning'; confirmation: (RecordConfirmation & { message: ReactNode }) | 'own'; tone?: 'default' | 'destructive' }
  | { confirm: 'none'; confirmation?: never; tone?: 'default' }
);
export function recordAction<T, Q = never>(action: ObjectAction<T, Q>, overrides: RecordActionOverrides<T>): RecordAction<T>;

export interface RecordFact {
  id: string;
  label: string;
  /** Null, undefined or an empty string is a missing value. */
  value: ReactNode;
  /** Why it is missing. Defaults to `notReported`. */
  missing?: MissingValueReason;
  testId?: string;
}

export interface RecordFactsProps {
  facts: readonly RecordFact[];
  /** `grid` for a card across the page, `side` for the side column of a leaf record. */
  layout?: 'grid' | 'side';
  testId?: string;
}

export function RecordFacts(props: RecordFactsProps): JSX.Element;

/** The read of `load`, for a page that needs the record above the shell. Spread the result into `RecordPage`. */
export function useRecordSource<T>(id: string, load: (id: string, signal: AbortSignal) => Promise<T>): RecordSource<T>;
```

Default test ids are `<testId>-<name>`: `loading`, `forbidden`, `not-found`, `error`, `error-action`, `error-home`, `refresh-failed`, `refresh-retry`, `header`, `title`, `status`, `identity`, `scope`, `scope-badge`, `org-link`, `scope-line`, `scope-line-action`, `facts`, `banners`, `actions`, `action-<id>`, `more`, `confirm`, `confirm-dialog`, `tab-<id>`.

## The ten points, checked against the plan

All ten hold. None is wrong. Where I built a point in a particular way, the reason is here.

| # | Needed by | Built as |
|---|---|---|
| 1 | C4b (Deactivate), C2a (Archive), C2b (Delete), C3b (registry) | `confirm` decides, `tone` only draws. The type requires `confirmation` with every `confirm`, so "it has its own dialog" cannot be forgotten. `recordAction` asks the same for registry actions. Tested with `useFlowListActions` (Delete draft) and with every confirmed record action of `buildDeviceActions`. |
| 2 | C3b (a device's state changes under an open dialog), C4b | Only the id decides what runs. The words of the dialog follow the live action. |
| 3 | C3a | `hashKeys` on the tab. The plan's `a tab change keeps the hash parts the device page owns` is compatible: keys nobody declared stay. |
| 4 | all | A root imports and draws `RecordPage`. A variant draws `RecordHeader`, or `RecordPage`, because `RecordPage` with a body draws the shell's header itself. |
| 5 | C4b, C3b (reboot, safe mode, restart agent) | `confirm: 'warning'`; a message is required, since "cannot be undone" would be untrue. A `warning` action may be the primary one, a destructive one never is. |
| 6 | C4a, C4b | `body` in place of `tabs`; both or neither is a type error. `RecordState` is exported. |
| 7 | C2a | `notFoundDetail` resolves to `{ card }`. |
| 8 | C4a, C3a | `heading`, `scope.line`, `testId` on status and identity values, `testIds` for the other parts. |
| 9 | C2a (contacts) | Items and second lines wrap at any character; the menu is at most 28rem and never wider than the screen. Rule 13 names the layout, `body` and the route list. |
| 10 | C2a, C2b, C3a | The real `ObjectList`, with `hashPrefix` equal to the tab id. Back on the tab, its first request already carries the filter. |

## For the briefs of the next waves

Each wave removes its own line from `lib/__tests__/baselines/record-pages-use-record-layout.txt`; the guard fails if the line stays.

- **C2a, organization.** Suspended, archived and merged: `notFoundDetail` returns `{ card }` with the present cards. The card brings its own heading. Archive: `confirm: 'destructive', tone: 'default', confirmation: 'own'`; Merge: the same without `tone`.
- **C2b, flow.** `resolveTab` for `#step-<id>`. `flow` is not an `EntityKind` yet. The flow registry has no `record` surface: pass `surfaces: ['record']` to `recordAction`, with `confirmation: 'own'` for `delete_draft`, whose `run` opens its dialog, and render the hook's `element`.
- **C3a, device.** Controlled record, hash left to the shell. Give the event log tab `hashKeys: ['from', 'to', 'source']`. `testIds: { identity: 'device-header-subline', scope: 'device-header-location', scopeLine: 'device-scope-cue', actions: 'device-header-actions' }`, `testId: 'device-header-hostname'` on the hostname, `device-status-pill` on the status, and `device-scope-switch` on `scope.line.action`. The cue test passes the working organization as a prop, so set `scope.line.show` from it. `scope` is a container of its own, so that `device-header-location` holds the links.
- **C3b, device actions.** The dialogs of the page stay with `confirmation: 'own'` (reboot, safe mode, shutdown, decommission, leaving maintenance). **Wake is the exception:** the registry marks it as confirmed, for the bulk bar, and the record page runs it at once today. With `'own'` it keeps doing so; with words it would be asked for the first time. For permanent delete, check in the page that its handler opens the dialog before you write `'own'`: the type records the answer, it cannot verify it. The shell does not read `visibleFor`, `facts` or `recordLabel` of the registry: filter with `visibleFor` first, and pass `label` as an override. `run` is called with one id and empty `facts`.
- **C4a, ticket.** `RecordPage` with `body` (or `RecordState` and `RecordHeader` apart, if the queue keeps the frame). `heading: { id: TICKET_FOCUS_SUBJECT_ID, muted, edit, field }`, `testIds: { title: 'ticket-workbench-subject', more: 'ticket-workbench-more' }`. While `field` is shown, a hidden `h1` keeps the id, without the test id: the existing test wants `ticket-workbench-subject` absent then. The two phone tabs, and keeping both panels mounted, belong to the body.
- **C4b, configuration policy.** `body` with `activeTab` and `onTabChange`. Deactivate: `confirm: 'warning'` with the sentence that names the child policies. The dialog's button is `<testId>-confirm`; to keep `config-policy-deactivate-confirm`, use `'own'` with the present dialog. The unsaved guard stays the page's: the shell only calls `onTabChange`.
- **All.** With `body` the shell never touches the hash. `ctx.openTab` then needs `onTabChange`, which the controlled form takes; without it a developer message is logged and nothing happens. `scope.line.show: true` does not override a partner-wide record or one without an organization.

## Seen red first

Tests were written before the code. On the first round's head, 33 of the new or changed tests failed and 131 passed: 15 for points 1, 2 and 5, 3 for point 3, 4 for point 4, 5 for the header slots, 4 for the body, the exported state and the card, 1 for `ActionMenu`, and the `ObjectList` test. That last one failed for a reason of its own: it looked for a tab button that the test environment, which has no layout, folds into the More menu. I corrected it and ran it on the old sources: it passes there too. **So point 10 guards what already worked; there was no fault.**

Two device rows of the registry test (Wake, Maintenance off) got matching device states after that run; the file was run on the old sources again, with the same 15 failures. A later test, that a rewrite to a tab keeps that tab's own keys, was seen red against the new code before the fix. The four type rules are `@ts-expect-error` lines, checked by the typecheck.

15 mutations of the new code: 14 red at once. One stayed green (a body page writing the hash through `ctx.openTab`); a test was added and it is red now.

## Checks

| Check | Result |
|---|---|
| Record, site, states, action menu, bulk bar, breadcrumb and site link tests | 42 files, 397 passed |
| Other users of `ActionMenu` (organizations, flow list actions, start chat, device card, device list, roving rows) | 43 files, 619 passed |
| `src/lib/i18n`, `src/locales` | 50 files, 975 passed |
| `src/lib/__tests__` (all web guards) | 48 files, 823 passed, 1 todo |
| `pnpm pre-pr` (contracts, eslint and typecheck of `@breeze/web`), after the merge | 57 passed, 0 failed, 0 skipped |
| Site page in Chromium, 375 and 1280 px, API stubbed | no sideways scroll, no page error; unknown tab becomes Overview; Edit opens Details; Back returns |
| `ActionMenu` in Chromium, 320, 375 and 1280 px, 130-character email | inside the screen, wrapped, nothing cut |

Every suite ran on the final code. The merge of main brought only files under `docs/`.

No separate reviewer ran in this round: the brief did not ask for one. I read the difference through myself.

## Refused calls

None. One push, the body update and the `@strix-security review` comment were accepted.

## Not verified

- The full web suite and all API suites: left to CI, whose result was not watched.
- `e2e-tests/tests/sites-reachability.spec.ts`: needs a running stack.
- The site page against a real API, and with a screen reader.
- The slots that no page uses yet, in a browser.
- The two new sentences and the other translations, by a native speaker.

## Decisions for the owner

1. **A confirmed action that is gone or disabled by then** closes the dialog with a warning message, also when the dialog had been open for long. It does not offer to try again.
2. **`shared/list/types.ts` still knows only `'destructive' | 'none'`.** That folder belongs to another worker, so `warning` exists on the record only. If lists should have it too, the type can move there.
3. **Keys of a list that is mounted without `hashPrefix`** count as unknown and stay on a tab change. A page that hosts a list must give it the tab's id as prefix.
4. The decisions of the first round stand: no switch action on the site record (it would drop an unsaved draft), Edit as the filled button, the seven unused `settings` locale keys, the uncertain routes.
