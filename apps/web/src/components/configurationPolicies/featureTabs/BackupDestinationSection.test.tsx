import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import BackupDestinationSection, { destinationPrefixError, emptyConfigForm, providerLabel } from './BackupDestinationSection';
import { FeatureReadOnlyContext } from './featureEditing';

// DBT-5: Chrome ignores `autoComplete="off"` on password-type inputs and
// autofills the operator's saved Breeze login into the S3 credential fields.
// The repo convention for credential forms (e.g. AddDnsIntegrationModal,
// ChangePasswordForm) is `autoComplete="off"` on plain-text secret-ish inputs
// and `autoComplete="new-password"` on `type="password"` inputs — Chrome
// respects `new-password` as "do not offer a saved credential here".
beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'backup', action: '*' }] } as never });
});

describe('BackupDestinationSection credential autofill (DBT-5)', () => {
  const baseProps = {
    configs: [],
    configsLoading: false,
    selectedConfigId: '',
    onSelect: vi.fn(),
    mode: 'create' as const,
    onStartCreate: vi.fn(),
    onCancelForm: vi.fn(),
    onBeginEdit: vi.fn(),
    form: { ...emptyConfigForm, provider: 's3' as const },
    onFormChange: vi.fn(),
    fieldErrors: {},
    testStatus: 'idle' as const,
    onTest: vi.fn(),
  };

  it('disables autofill on the S3 access key ID and secret access key inputs', () => {
    render(<BackupDestinationSection {...baseProps} />);

    const accessKeyInput = screen.getByPlaceholderText('AKIA...');
    const secretKeyInput = screen.getByPlaceholderText('Secret key');

    expect(accessKeyInput).toHaveAttribute('autoComplete', 'off');
    expect(secretKeyInput).toHaveAttribute('type', 'password');
    expect(secretKeyInput).toHaveAttribute('autoComplete', 'new-password');
  });
});

// #8152: an org with zero destinations showed the "Backups need a destination
// first" empty state with no way to act on it — the only "New destination"
// tile lived inside the grid of existing destinations.
describe('BackupDestinationSection empty state (#8152)', () => {
  const baseProps = {
    configs: [],
    configsLoading: false,
    selectedConfigId: '',
    onSelect: vi.fn(),
    mode: 'select' as const,
    onStartCreate: vi.fn(),
    onCancelForm: vi.fn(),
    onBeginEdit: vi.fn(),
    form: { ...emptyConfigForm },
    onFormChange: vi.fn(),
    fieldErrors: {},
    testStatus: 'idle' as const,
    onTest: vi.fn(),
  };

  it('offers a create action when the org has no destinations', () => {
    const onStartCreate = vi.fn();
    render(<BackupDestinationSection {...baseProps} onStartCreate={onStartCreate} />);

    const button = screen.getByTestId('backup-destination-empty-create');
    expect(button).toHaveTextContent('New destination');
    fireEvent.click(button);
    expect(onStartCreate).toHaveBeenCalledTimes(1);
  });

  it('hides the empty-state create action while the form is open', () => {
    render(<BackupDestinationSection {...baseProps} mode="create" />);

    expect(screen.queryByTestId('backup-destination-empty-create')).not.toBeInTheDocument();
  });
});

// #7081: the S3 key prefix now relocates new snapshots, so the form explains
// what it does and flags a prefix the server would refuse.
describe('BackupDestinationSection key prefix (#7081)', () => {
  const baseProps = {
    configs: [],
    configsLoading: false,
    selectedConfigId: '',
    onSelect: vi.fn(),
    mode: 'create' as const,
    onStartCreate: vi.fn(),
    onCancelForm: vi.fn(),
    onBeginEdit: vi.fn(),
    form: { ...emptyConfigForm, provider: 's3' as const },
    onFormChange: vi.fn(),
    fieldErrors: {},
    testStatus: 'idle' as const,
    onTest: vi.fn(),
  };

  it('explains where new snapshots go and that existing ones stay', () => {
    render(<BackupDestinationSection {...baseProps} />);
    expect(screen.getByText(
      'Key prefix for this destination. New snapshots are stored under <prefix>/snapshots/. Existing snapshots stay where they are. Changing it makes the next backup a full backup.',
    )).toBeInTheDocument();
  });

  it.each([
    ['a//b', 'Invalid key prefix: it must not contain empty, "." or ".." segments.'],
    ['msp/Snapshots', 'Invalid key prefix: it must not contain a "snapshots" segment.'],
    ['has space', "Invalid key prefix: use only letters, digits and ! _ . * ' ( ) - in each segment, separated by /."],
    ['x'.repeat(257), 'Invalid key prefix: it must be at most 256 characters.'],
  ])('shows the validator message inline for %s', (prefix, message) => {
    render(<BackupDestinationSection {...baseProps} form={{ ...baseProps.form, prefix }} />);
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it.each(['', 'msp/acme', '/msp/acme/'])('shows no prefix error for %j', (prefix) => {
    render(<BackupDestinationSection {...baseProps} form={{ ...baseProps.form, prefix }} />);
    expect(screen.queryByText(/Invalid key prefix/)).not.toBeInTheDocument();
  });

  it('destinationPrefixError ignores a local destination whatever prefix the form holds', () => {
    expect(destinationPrefixError({ ...emptyConfigForm, provider: 'local', prefix: 'a//b' })).toBeNull();
    expect(destinationPrefixError({ ...emptyConfigForm, provider: 's3', prefix: 'a//b' })).toMatch(/^Invalid key prefix/);
  });
});

// Network shares are not supported as local destinations; the local form no
// longer suggests a UNC share or a NAS path.
describe('BackupDestinationSection local destination copy', () => {
  const baseProps = {
    configs: [],
    configsLoading: false,
    selectedConfigId: '',
    onSelect: vi.fn(),
    mode: 'create' as const,
    onStartCreate: vi.fn(),
    onCancelForm: vi.fn(),
    onBeginEdit: vi.fn(),
    form: { ...emptyConfigForm, provider: 'local' as const },
    onFormChange: vi.fn(),
    fieldErrors: {},
    testStatus: 'idle' as const,
    onTest: vi.fn(),
  };

  it('does not suggest a UNC or NAS share for a local destination', () => {
    const { container } = render(<BackupDestinationSection {...baseProps} />);
    const text = container.textContent ?? '';
    const placeholders = Array.from(container.querySelectorAll('input'))
      .map((input) => input.getAttribute('placeholder') ?? '')
      .join(' ');

    expect(text).not.toMatch(/UNC/);
    expect(text).not.toMatch(/mounted NAS/i);
    expect(placeholders).not.toContain('\\\\');
    expect(text).toMatch(/network shares[^.]*not supported/i);
  });
});

describe('BackupDestinationSection for a read-only viewer (#12469)', () => {
  const baseProps = {
    configsLoading: false,
    onSelect: vi.fn(),
    mode: 'select' as const,
    onStartCreate: vi.fn(),
    onCancelForm: vi.fn(),
    onBeginEdit: vi.fn(),
    form: { ...emptyConfigForm },
    onFormChange: vi.fn(),
    fieldErrors: {},
    testStatus: 'idle' as const,
    onTest: vi.fn(),
  };
  const config = { id: 'cfg-1', name: 'Primary', provider: 's3', details: { bucket: 'b', region: 'r' } } as never;

  it('a read-only viewer gets no create, edit or test destination controls', () => {
    const { unmount } = render(
      <FeatureReadOnlyContext.Provider value>
        <BackupDestinationSection {...baseProps} configs={[]} selectedConfigId="" />
      </FeatureReadOnlyContext.Provider>,
    );
    expect(screen.queryByTestId('backup-destination-empty-create')).toBeNull();
    unmount();
    render(
      <FeatureReadOnlyContext.Provider value>
        <BackupDestinationSection {...baseProps} configs={[config]} selectedConfigId="cfg-1" />
      </FeatureReadOnlyContext.Provider>,
    );
    expect(screen.getByText('Primary')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Test/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /New destination/ })).toBeNull();
  });

  it.each([
    ['host_not_found', /server name .* could not be found/i],
    ['access_denied', /refused the access key/i],
  ])('shows the last test failed (%s), in words, in place of Active', (reason, words) => {
    const failed = {
      ...(config as object), enabled: true,
      lastTest: { status: 'failed', reason, checkedAt: '2026-12-01T10:00:00.000Z' },
      providerCapabilities: { objectLock: { supported: false, checkedAt: '2026-12-01T10:00:00.000Z', error: 'getaddrinfo ENOTFOUND x' } },
    };
    render(<BackupDestinationSection {...baseProps} configs={[failed as never]} selectedConfigId="cfg-1" />);
    expect(screen.getByTestId('backup-destination-state')).toHaveTextContent('Last test failed');
    expect(screen.queryByText('Active')).toBeNull();
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.queryByText(/ENOTFOUND/)).toBeNull();
  });

  it('says a destination passed its last test', () => {
    const passed = { ...(config as object), enabled: true, lastTest: { status: 'success', reason: null, checkedAt: '2026-12-01T10:00:00.000Z' } };
    render(<BackupDestinationSection {...baseProps} configs={[passed as never]} selectedConfigId="cfg-1" />);
    expect(screen.getByTestId('backup-destination-state')).toHaveTextContent('Active');
  });

  it('a policy editor whose role may not change backups gets none either', () => {
    act(() => useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'devices', action: '*' }] } as never }));
    render(<BackupDestinationSection {...baseProps} configs={[config]} selectedConfigId="cfg-1" />);
    expect(screen.getByText('Primary')).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('an editor gets them', () => {
    render(<BackupDestinationSection {...baseProps} configs={[config]} selectedConfigId="cfg-1" />);
    expect(screen.getByRole('button', { name: /Edit/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Test/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New destination/ })).toBeInTheDocument();
  });
});

describe('Test connection keeps its name', () => {
  const config = { id: 'cfg-1', name: 'Primary', provider: 's3', enabled: true, details: { bucket: 'b', region: 'r' } } as never;
  const section = (testStatus: 'idle' | 'testing' | 'success' | 'failed' | 'unsupported', onTest = vi.fn(), onSelect = vi.fn()) => (
    <BackupDestinationSection
      configs={[config]} configsLoading={false} selectedConfigId="cfg-1" onSelect={onSelect} mode="select"
      onStartCreate={vi.fn()} onCancelForm={vi.fn()} onBeginEdit={vi.fn()} form={{ ...emptyConfigForm }}
      onFormChange={vi.fn()} fieldErrors={{}} testStatus={testStatus} onTest={onTest}
    />
  );
  const button = () => screen.getByRole('button', { name: 'Test connection' });

  it.each([
    ['success', 'Connected'],
    ['failed', 'Failed'],
    ['unsupported', 'Not tested here'],
  ] as const)('after a test (%s) the result stands beside it, and it can be pressed again', (status, words) => {
    const onTest = vi.fn();
    const view = render(section('idle', onTest));
    // There before the result, so that a screen reader hears the text arrive.
    const result = screen.getByRole('status');
    expect(result).toBeEmptyDOMElement();
    view.rerender(section(status, onTest));
    expect(result).toHaveTextContent(words);
    expect(button()).toHaveTextContent(/^Test connection$/);
    fireEvent.click(button());
    expect(onTest).toHaveBeenCalledTimes(1);
  });

  it('keeps the focus while it tests, and a second press does nothing', () => {
    const onTest = vi.fn();
    const onSelect = vi.fn();
    const view = render(section('idle', onTest, onSelect));
    button().focus();
    view.rerender(section('testing', onTest, onSelect));
    expect(screen.getByRole('status')).toHaveTextContent('Testing...');
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveFocus();
    fireEvent.click(button());
    expect(onTest).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('the kind of a backup destination in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('names the local disk in that language and keeps a product name', () => {
    expect(providerLabel('local')).toBe('Lokaler Datenträger');
    expect(providerLabel('s3')).toBe('Amazon S3');
  });
});
