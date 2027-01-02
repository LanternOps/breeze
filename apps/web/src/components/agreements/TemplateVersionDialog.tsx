import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { downloadBlob } from '@/lib/downloadBlob';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { getTemplateVersion, getTemplateVersionFile, type TemplateVersionSummary } from '../../lib/api/contractTemplates';
import { StatusPill } from '../billing/shared/StatusPill';
import { UserLink } from '../remote/UserLink';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { MissingValue, ReadRegion, readBody, useRead } from '../shared/states';
import AgreementText from './AgreementText';

interface Props {
  templateId: string;
  templateName: string;
  /** The version as the editor's list has it; undefined when the template has no such version. */
  version: TemplateVersionSummary | undefined;
  /** The text in the editor started from this version; undefined for somebody who has no editor. */
  edited: boolean | undefined;
  onClose: () => void;
}

/**
 * One version of an agreement template, for reading only. It reads what it
 * shows by itself, so the editor behind it keeps its text and its own reads.
 */
export default function TemplateVersionDialog({ templateId, templateName, version, edited, onClose }: Props): JSX.Element {
  const { t } = useTranslation(['billing', 'common']);
  const headingId = useId();
  const title = version ? t('agreements.templateEditor.version.title', { number: version.versionNumber }) : t('agreements.templateEditor.version.unknownTitle');
  return (
    <Dialog open onClose={onClose} title={title} labelledBy={headingId} maxWidth="3xl" className="space-y-4 p-6">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={headingId} className="text-lg font-semibold">{title}</h2>
        {version && (
          <StatusPill
            role={version.status === 'published' ? 'success' : 'neutral'}
            label={t(/* i18n-dynamic */ `contracts.templateEditor.versionStatus.${version.status}`)}
          />
        )}
      </div>
      {version ? (
        <>
          {edited !== undefined && (
            <p className="text-sm text-muted-foreground" data-testid="template-version-notice">
              {edited ? t('agreements.templateEditor.version.edited') : t('agreements.templateEditor.version.notEdited')}
            </p>
          )}
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <Fact label={t('agreements.templateEditor.version.saved')}>{formatDateTime(version.createdAt)}</Fact>
            <Fact label={t('agreements.templateEditor.version.published')}>
              {version.publishedAt ? formatDateTime(version.publishedAt) : t('agreements.templateEditor.version.notPublished')}
            </Fact>
            <Fact label={t('agreements.templateEditor.version.author')} testId="template-version-author">
              <Author id={version.createdBy} />
            </Fact>
          </dl>
          {version.sourceType === 'uploaded'
            ? <UploadedVersion key={version.id} templateId={templateId} templateName={templateName} version={version} />
            : <WrittenVersion templateId={templateId} version={version} />}
        </>
      ) : (
        <p className="text-sm">{t('agreements.templateEditor.version.unknown')}</p>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={onClose}
          data-testid="template-version-close"
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
        >
          {t('common:actions.close')}
        </button>
      </div>
    </Dialog>
  );
}

function Fact({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd data-testid={testId}>{children}</dd>
    </div>
  );
}

/** The version names its author by id only; the name is read from the user, where the person may read one. */
function Author({ id }: { id: string | null }) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  const mayRead = can('users', 'read');
  const user = useRead(id && mayRead ? `/users/${encodeURIComponent(id)}` : null, async (path, signal) =>
    readBody<{ name?: string | null; email?: string | null }>(await fetchWithAuth(path, { signal })),
  );
  if (!id) return <MissingValue reason="notReported" filterable />;
  if (!mayRead) return <>{t('agreements.templateEditor.version.authorHidden')}</>;
  if (user.loading) return <>{t('agreements.templateEditor.version.authorLoading')}</>;
  const name = user.data?.name || user.data?.email;
  return name ? <UserLink id={id} name={name} /> : <>{t('agreements.templateEditor.version.authorUnknown')}</>;
}

function WrittenVersion({ templateId, version }: { templateId: string; version: TemplateVersionSummary }) {
  const { t } = useTranslation('billing');
  const read = useRead(version.id, async (versionId) =>
    (await readBody<{ data: TemplateVersionSummary }>(await getTemplateVersion(templateId, versionId))).data,
  );
  return (
    <ReadRegion
      read={read}
      label={t('contracts.templateEditor.body')}
      errorTitle={t('agreements.templateEditor.version.readFailed')}
      layout="rows"
      testId="template-version"
      size="sm"
    >
      {({ bodyHtml }) => bodyHtml
        ? <AgreementText html={bodyHtml} testId="template-version-text" />
        : <p className="text-sm text-muted-foreground">{t('agreements.templateEditor.version.empty')}</p>}
    </ReadRegion>
  );
}

function UploadedVersion({ templateId, templateName, version }: { templateId: string; templateName: string; version: TemplateVersionSummary }) {
  const { t } = useTranslation('billing');
  const [busy, setBusy] = useState(false);
  // The dialog can be closed, or show another version, before the file is here.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  const download = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await getTemplateVersionFile(templateId, version.id);
      if (res.status === 401) {
        if (open.current) void navigateTo('/login', { replace: true });
        return;
      }
      if (!res.ok) throw new Error(`status ${res.status}`);
      const file = await res.blob();
      if (open.current) downloadBlob(file, `${templateName} v${version.versionNumber}.pdf`);
    } catch (err) {
      console.error('[TemplateVersionDialog] the file could not be read', err);
      if (open.current) showToast({ type: 'error', message: t('agreements.templateEditor.version.fileFailed') });
    } finally {
      if (open.current) setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/30 p-3 text-sm">
      <p className="min-w-0 flex-1">{t('agreements.templateEditor.version.uploaded')}</p>
      <button
        type="button"
        onClick={() => void download()}
        aria-disabled={busy || undefined}
        data-testid="template-version-download"
        className="inline-flex items-center gap-1.5 rounded-md border bg-background px-3 py-1.5 font-medium hover:bg-muted aria-disabled:opacity-50"
      >
        <Download className="h-4 w-4" aria-hidden="true" />
        {t('agreements.templateEditor.version.download')}
      </button>
    </div>
  );
}
