/**
 * The Software Inventory titles list's two extension points (#7947 W2, contract
 * C5 of docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md).
 * Another feature adds a row action or a status line from a file of its own and
 * appends one line here; it does not edit the page (`SoftwareInventory.tsx`) or
 * the providers below.
 */
import type { ReactNode } from 'react';
import type { ObjectAction } from '../../shared/list/types';
import type { SettledRows } from '../../shared/list/useListSelection';
import { useCreatePolicyTitleAction } from './createPolicyAction';
import { usePolicyListTitleActions } from './policyListActions';
import { useTitleRemovalActions } from '../removal/titleRemovalActions';
import { titleRemovalStatusLine } from '../removal/TitleRemovalStatus';
import type { SoftwareTitleQuery, SoftwareTitleRow } from './types';

export interface SoftwareTitleActionContext {
  scope: 'all' | 'org';
  orgId: string | null;
  siteId: string | null;
  /** Reloads the list after a change, keeping its page, sort and search. */
  refresh(): void;
  /**
   * After a change to titles: unticks them and reads the rows again in place;
   * other ticks stay. A page without it reloads the list.
   */
  written?(done: SettledRows<SoftwareTitleQuery>): void;
  /** Opens the software policy editor with a new policy prefilled. */
  openPolicies(prefill: { name: string; vendor?: string; mode?: string }): void;
}

export type SoftwareTitleActionProvider = (ctx: SoftwareTitleActionContext) => {
  actions: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[];
  /** A dialog the provider owns, rendered once by the page. */
  element?: ReactNode;
};

/**
 * Hooks, called in this order on every render of the page. The array is a
 * module constant, so the order never changes between renders.
 */
export const SOFTWARE_TITLE_ACTION_PROVIDERS: readonly SoftwareTitleActionProvider[] = [
  usePolicyListTitleActions,
  useCreatePolicyTitleAction,
  useTitleRemovalActions,
];

/** Lines drawn under a title's policy badge; one that returns null draws nothing. */
export const SOFTWARE_TITLE_STATUS_LINES: ReadonlyArray<(row: SoftwareTitleRow) => ReactNode | null> = [
  titleRemovalStatusLine,
];
