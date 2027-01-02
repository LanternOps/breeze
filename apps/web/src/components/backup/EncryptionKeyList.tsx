import { useCallback, useEffect, useMemo, useState } from 'react';
import { Key, Lock } from 'lucide-react';
import { cn } from '@/lib/utils';
import { extractApiError } from '@/lib/apiError';
import { fetchWithAuth } from '../../stores/auth';
import { formatTime } from './backupDashboardHelpers';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';
import { ErrorState } from '../shared/states/ErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { ObjectList, type ListColumn } from '../shared/list';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import '../../lib/i18n';
import { readJsonBody } from '@/lib/readJsonBody';

// ── Types ──────────────────────────────────────────────────────────

// Shape the API actually returns for GET /backup/encryption/keys.
type EncryptionKey = {
  id: string;
  name: string;
  keyType: string;
  isActive: boolean;
  createdAt: string;
  expiresAt?: string | null;
};

const KEY_TYPE_LABELS: Record<string, string> = {
  aes_256: 'AES-256',
  rsa_2048: 'RSA-2048',
};

const COLUMN_IDS = ['name', 'type', 'status', 'created', 'expires'];

function columnsOf(t: TFunction<'backup'>): ListColumn<EncryptionKey>[] {
  const typeOf = (key: EncryptionKey) => KEY_TYPE_LABELS[key.keyType] ?? key.keyType;
  const statusOf = (key: EncryptionKey) => (key.isActive ? t('encryptionKeyList.statusActive') : t('encryptionKeyList.statusInactive'));
  return [
    { id: 'name', label: t('encryptionKeyList.name'), sortKey: 'name', locked: true, card: 'title', exportValue: (key) => key.name, cell: (key) => key.name },
    {
      id: 'type', label: t('encryptionKeyList.type'), sortKey: 'type', exportValue: typeOf,
      cell: (key) => <span className="font-mono text-xs text-muted-foreground">{typeOf(key)}</span>,
    },
    {
      id: 'status', label: t('encryptionKeyList.status'), sortKey: 'status', exportValue: statusOf,
      cell: (key) => (
        <span
          className={cn(
            'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
            key.isActive ? 'bg-success/10 text-success-ink' : 'bg-muted text-muted-foreground',
          )}
        >
          {statusOf(key)}
        </span>
      ),
    },
    {
      id: 'created', label: t('encryptionKeyList.created'), sortKey: 'created',
      exportValue: (key) => Date.parse(key.createdAt) || null, cell: (key) => formatTime(key.createdAt),
    },
    {
      id: 'expires', label: t('encryptionKeyList.expires'), sortKey: 'expires',
      exportValue: (key) => (key.expiresAt ? Date.parse(key.expiresAt) || null : null),
      cell: (key) => (key.expiresAt ? formatTime(key.expiresAt) : <MissingValue reason="none" />),
    },
  ];
}

// ── Component ─────────────────────────────────────────────────────

// Client-side encryption is a hidden feature in the feature maturity registry:
// the list (and its request) mounts only while the server previews it.
export default function EncryptionKeyList() {
  return (
    <FeatureGate feature="backup_client_encryption">
      <EncryptionKeyListBody />
    </FeatureGate>
  );
}

// Read-only on purpose: nothing consumes these keys yet, and the old page's
// create, rotate and deactivate requests were malformed against the API
// (missing key material, wrong HTTP verb), so none are offered.
function EncryptionKeyListBody() {
  const { t } = useTranslation('backup');
  const columns = useMemo(() => columnsOf(t), [t]);
  const [keys, setKeys] = useState<EncryptionKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');

  const fetchKeys = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/backup/encryption/keys');
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(extractApiError(data, ''));
      }
      const payload = await readJsonBody(response);
      const data = asList(payload);
      setKeys(Array.isArray(data) ? data : []);
      setLoadFailed(false);
    } catch (err) {
      console.error('[EncryptionKeyList] fetchKeys:', err);
      setLoadFailed(true);
      setError(err instanceof Error ? err.message : '');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('encryptionKeyList.loadingEncryptionKeys')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <MaturityBadge feature="backup_client_encryption" variant="banner" disclaimer={t('encryptionKeyList.unavailableNotice')} />
      {loadFailed && (
        <ErrorState
          testId="encryption-keys-error"
          title={t('encryptionKeyList.loadFailed')}
          message={error || undefined}
          onRetry={fetchKeys}
        />
      )}

      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <h3 className="flex items-center gap-2 font-semibold">
          <Lock className="h-4 w-4" /> {t('encryptionKeyList.encryptionKeys')}
        </h3>
        <p className="mt-2 text-sm text-muted-foreground">{t('encryptionKeyList.providerEncryptionNote')}</p>

        {loadFailed ? null : keys.length === 0 ? (
          <div className="mt-4 flex flex-col items-center py-8 text-center">
            <Key className="h-10 w-10 text-muted-foreground/40" />
            <p className="mt-2 text-sm text-muted-foreground">{t('encryptionKeyList.noEncryptionKeysConfigured')}</p>
          </div>
        ) : (
          <div className="mt-4">
            <ObjectList<EncryptionKey>
              listId="backup-encryption-keys"
              label={t('encryptionKeyList.encryptionKeys')}
              object={t('encryptionKeyList.encryptionKeys')}
              columns={columns}
              defaultColumns={COLUMN_IDS}
              source={{ kind: 'static', rows: keys }}
              getRowId={(key) => key.id}
              rowSelection={false}
              testId="encryption-keys"
            />
          </div>
        )}
      </div>
    </div>
  );
}
