// Hosts one runtime-extension top-level page. Mounted by the single generic
// route `pages/extensions/[name]/[...path].astro` — there is deliberately no
// per-extension page file. Resolves the page descriptor from the registry
// client (registry.ts) and hands the extension's declared element the
// `ExtensionPageContextV1` contract (`@breeze/extension-web-sdk`).
import '@/lib/i18n';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExtensionPageContextV1 } from '@breeze/extension-web-sdk';
import { useOrgScope } from '@/hooks/useOrgScope';
import { OrgRequiredGate } from '@/components/shared/OrgRequiredGate';
import { ErrorState, StateRegion, loadErrorFromThrown, type LoadError } from '@/components/shared/states';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { findExtensionPage, type ResolvedExtensionPage } from '@/lib/extensions/registry';
import ExtensionElementHost from './ExtensionElementHost';

export interface ExtensionPageHostProps {
  extensionName: string;
  /** Absolute path within the extension's own web namespace, e.g. `/dashboard`. */
  path: string;
}

function ExtensionPageSkeleton() {
  return (
    <div data-testid="extension-page-skeleton" className="animate-pulse space-y-4" aria-hidden="true">
      <div className="h-8 w-48 rounded bg-muted" />
      <div className="h-64 rounded-lg bg-muted/60" />
    </div>
  );
}

/** The standard not-found state for an extension page: absent (no such
 *  extension/page in the registry) and disabled (extension omitted from a
 *  live-rechecked registry response) are indistinguishable to the client by
 *  design — same as the API's asset route, which 404s both rather than
 *  giving a probing client an oracle. */
function ExtensionPageNotFound() {
  const { t } = useTranslation('common');
  return (
    <div
      data-testid="extension-page-not-found"
      className="flex flex-col items-center rounded-lg border border-dashed px-6 py-12 text-center"
    >
      <h1 className="text-base font-semibold">{t('extensionHost.pageNotFound')}</h1>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">
        {t('extensionHost.pageNotFoundHint')}
      </p>
    </div>
  );
}

type ResolutionState =
  | { status: 'loading' }
  | { status: 'not-found' }
  | { status: 'error'; error: LoadError }
  | { status: 'ready'; resolved: ResolvedExtensionPage };

function ExtensionPageHostContent({
  extensionName,
  path,
  organizationId,
}: {
  extensionName: string;
  path: string;
  organizationId: string;
}) {
  const [state, setState] = useState<ResolutionState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });

    findExtensionPage(extensionName, path)
      .then((resolved) => {
        if (cancelled) return;
        setState(resolved ? { status: 'ready', resolved } : { status: 'not-found' });
      })
      .catch((err: unknown) => {
        // The registry could not be read, which says nothing about this page.
        // After a 401 the skeleton stays: the auth redirect handles it.
        const error = loadErrorFromThrown(err);
        if (!cancelled && error) setState({ status: 'error', error });
      });

    return () => {
      cancelled = true;
    };
  }, [extensionName, path, attempt]);

  if (state.status === 'loading') return <ExtensionPageSkeleton />;
  if (state.status === 'not-found') return <ExtensionPageNotFound />;
  if (state.status === 'error') {
    return (
      <StateRegion label={extensionName}>
        <ErrorState
          testId="extension-page-error"
          kind={state.error.kind === 'timeout' ? 'timeout' : 'error'}
          message={state.error.message}
          onRetry={state.error.retryable ? () => setAttempt((n) => n + 1) : undefined}
        />
      </StateRegion>
    );
  }

  const context: ExtensionPageContextV1 = {
    contractVersion: 1,
    extensionName: state.resolved.extension.name,
    path,
    organizationId,
  };

  return (
    <>
      {extensionName === 'workspace' && (path === '/sources' || path === '/dashboard') && (
        <MaturityBadge feature="knowledge_sources" variant="banner" className="mb-4" />
      )}
      <ExtensionElementHost
        extensionName={state.resolved.extension.name}
        moduleUrl={state.resolved.extension.moduleUrl}
        elementName={state.resolved.page.element}
        context={context}
      />
    </>
  );
}

/** Bridges the resolved `useOrgScope()` value into `ExtensionPageHostContent`
 *  — `OrgRequiredGate` (below) guarantees `scope === 'org'` by the time this
 *  renders, so `organizationId` is a concrete string, never a query-string
 *  value or `null` (the page context contract requires a non-empty org id). */
function ExtensionPageHostOrgBridge({ extensionName, path }: ExtensionPageHostProps) {
  const scope = useOrgScope();
  if (scope.status !== 'resolved' || scope.scope !== 'org') {
    // Unreachable in practice: OrgRequiredGate only renders its children once
    // scope has resolved to a concrete org. Defensive, not a real UI state.
    return null;
  }
  return (
    <ExtensionPageHostContent extensionName={extensionName} path={path} organizationId={scope.orgId} />
  );
}

export default function ExtensionPageHost({ extensionName, path }: ExtensionPageHostProps) {
  const { t } = useTranslation('common');
  return (
    <OrgRequiredGate description={t('extensionHost.chooseOrganization')}>
      <ExtensionPageHostOrgBridge extensionName={extensionName} path={path} />
    </OrgRequiredGate>
  );
}
