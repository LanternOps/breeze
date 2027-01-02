import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyLocale, i18n } from '@/lib/i18n';
import OneDriveHelperTab from './OneDriveHelperTab';
import { FeatureDirtyReporterContext } from './featureEditing';
import type { FeatureLink } from './types';
import * as onedriveApi from '../../../lib/api/onedrive';
import type { OneDriveLibrary } from '../../../lib/api/onedrive';

const saveMock = vi.fn();
const removeMock = vi.fn();
const clearErrorMock = vi.fn();

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: undefined,
    clearError: clearErrorMock,
  }),
}));

// The add-library flow now runs through OneDriveLibraryPicker, which calls the
// onedrive api module. Mock it so the tab tests drive the REAL picker.
vi.mock('../../../lib/api/onedrive', () => ({
  fetchM365ConnectionStatus: vi.fn(),
  fetchOneDriveLibraries: vi.fn(),
}));

const mockedStatus = vi.mocked(onedriveApi.fetchM365ConnectionStatus);
const mockedLibraries = vi.mocked(onedriveApi.fetchOneDriveLibraries);

function graphLib(overrides: Partial<OneDriveLibrary> = {}): OneDriveLibrary {
  return {
    siteId: 'sp!composite',
    siteName: 'Finance Site',
    siteUrl: 'https://contoso.sharepoint.com/sites/finance',
    driveId: 'drive-1',
    listId: 'l1',
    libraryName: 'Finance',
    tenantId: 't1',
    webId: 'w1',
    spSiteId: 's1',
    autoMountValue: 'tenantId=t1&siteId=s1&webId=w1&listId=l1',
    ...overrides,
  };
}

const baseProps = {
  policyId: 'policy-1',
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

describe('OneDriveHelperTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue({
      id: 'link-1',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: {},
    });
  });

  it('renders defaults when no link exists (KFM off hides folder checkboxes)', () => {
    render(<OneDriveHelperTab {...baseProps} existingLink={undefined} />);

    // Base toggles present.
    expect(screen.getByTestId('onedrive-toggle-silent')).toBeTruthy();
    expect(screen.getByTestId('onedrive-toggle-fod')).toBeTruthy();
    expect(screen.getByTestId('onedrive-toggle-kfm')).toBeTruthy();
    expect(screen.getByTestId('onedrive-toggle-restart')).toBeTruthy();

    // KFM is off by default -> folder checkboxes + tenant association hidden.
    expect(screen.queryByTestId('onedrive-kfm-folder-Desktop')).toBeNull();
    expect(screen.queryByTestId('onedrive-tenant-association')).toBeNull();

    // No libraries yet.
    expect(screen.queryByTestId('onedrive-lib-row-0')).toBeNull();
  });

  it('seeds state from existingLink.inlineSettings', () => {
    const existingLink: FeatureLink = {
      id: 'link-1',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: {
        silentAccountConfig: true,
        filesOnDemand: true,
        kfmSilentOptIn: true,
        kfmFolders: ['Desktop', 'Documents'],
        kfmBlockOptOut: true,
        tenantAssociationId: 'tenant-guid-123',
        restartOnChange: false,
        libraries: [
          {
            libraryId: 'tenantId=t1&siteId=s1',
            displayName: 'Marketing Share',
            siteUrl: 'https://contoso.sharepoint.com/sites/marketing',
            targetingMode: 'everyone',
            hiveScope: 'hkcu',
            enabled: true,
          },
        ],
      },
    };

    render(<OneDriveHelperTab {...baseProps} existingLink={existingLink} />);

    // KFM on -> folder checkboxes + tenant association visible and seeded.
    const desktop = screen.getByTestId('onedrive-kfm-folder-Desktop') as HTMLInputElement;
    const pictures = screen.getByTestId('onedrive-kfm-folder-Pictures') as HTMLInputElement;
    expect(desktop.checked).toBe(true);
    expect(pictures.checked).toBe(false);
    expect((screen.getByTestId('onedrive-tenant-association') as HTMLInputElement).value).toBe('tenant-guid-123');

    // Library row seeded.
    expect(screen.getByTestId('onedrive-lib-row-0')).toBeTruthy();
    expect(screen.getByText('Marketing Share')).toBeTruthy();
  });

  it('Save posts the full allowlisted payload', async () => {
    render(<OneDriveHelperTab {...baseProps} existingLink={undefined} />);

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const [linkId, payload] = saveMock.mock.calls[0] as [
      string | null,
      { featureType: string; featurePolicyId: string | null; inlineSettings: Record<string, unknown> },
    ];
    expect(linkId).toBeNull();
    expect(payload.featureType).toBe('onedrive_helper');
    expect(payload.featurePolicyId).toBeNull();
    expect(payload.inlineSettings).toEqual({
      silentAccountConfig: true,
      filesOnDemand: true,
      kfmSilentOptIn: false,
      kfmFolders: ['Desktop', 'Documents', 'Pictures'],
      kfmBlockOptOut: false,
      tenantAssociationId: null,
      restartOnChange: true,
      libraries: [],
    });
  });

  // #5080: `featurePolicyId` means a standalone entity id — OneDrive Helper
  // is inline settings, so it must never carry the parent CONFIG policy's id.
  it('sends featurePolicyId: null even when a parent config policy is linked', async () => {
    render(<OneDriveHelperTab {...baseProps} linkedPolicyId="parent-1" existingLink={undefined} />);

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const [, payload] = saveMock.mock.calls[0] as [string | null, { featurePolicyId: string | null }];
    expect(payload.featurePolicyId).toBeNull();
  });

  it('adding a library via the Graph picker then saving includes it with targetingMode everyone', async () => {
    mockedStatus.mockResolvedValue(true);
    mockedLibraries.mockResolvedValue({ libraries: [graphLib()], skippedSites: [] });

    render(<OneDriveHelperTab {...baseProps} existingLink={undefined} />);

    // Open the picker and pick a Graph library.
    fireEvent.click(screen.getByTestId('onedrive-add-library-btn'));
    await waitFor(() => expect(screen.getByTestId('onedrive-picker-add-drive-1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('onedrive-picker-add-drive-1'));

    // Close the picker; the row is now on the tab.
    fireEvent.click(screen.getByTestId('onedrive-picker-close'));
    expect(screen.getByTestId('onedrive-lib-row-0')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const [, payload] = saveMock.mock.calls[0] as [
      string | null,
      { inlineSettings: { libraries: Array<Record<string, unknown>> } },
    ];
    expect(payload.inlineSettings.libraries).toHaveLength(1);
    expect(payload.inlineSettings.libraries[0]).toMatchObject({
      libraryId: 'tenantId=t1&siteId=s1&webId=w1&listId=l1',
      displayName: 'Finance',
      siteId: 's1', // spSiteId (bare GUID) flows through
      webId: 'w1',
      listId: 'l1',
      targetingMode: 'everyone',
      hiveScope: 'hkcu',
      enabled: true,
    });
  });

  it('picker manual fallback rejects an id that does not start with tenantId=', async () => {
    // Disconnected → picker surfaces the manual-paste fallback directly.
    mockedStatus.mockResolvedValue(false);

    render(<OneDriveHelperTab {...baseProps} existingLink={undefined} />);

    fireEvent.click(screen.getByTestId('onedrive-add-library-btn'));
    await waitFor(() => expect(screen.getByTestId('onedrive-picker-manual-id')).toBeTruthy());

    // Disconnected → libraries never fetched.
    expect(mockedLibraries).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('onedrive-picker-manual-id'), {
      target: { value: 'not-a-composite-id' },
    });
    fireEvent.change(screen.getByTestId('onedrive-picker-manual-name'), {
      target: { value: 'Bad' },
    });
    fireEvent.click(screen.getByTestId('onedrive-picker-manual-submit'));

    // Not added to the tab.
    expect(screen.queryByTestId('onedrive-lib-row-0')).toBeNull();
    expect(screen.getByText(/must start with/i)).toBeTruthy();
  });

  it('graph_group mode without group id or name disables Save and shows a hint', () => {
    const existingLink: FeatureLink = {
      id: 'link-1',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: {
        libraries: [
          {
            libraryId: 'tenantId=t1&siteId=s1',
            displayName: 'Marketing',
            targetingMode: 'everyone',
            hiveScope: 'hkcu',
            enabled: true,
          },
        ],
      },
    };

    render(<OneDriveHelperTab {...baseProps} existingLink={existingLink} />);

    fireEvent.change(screen.getByTestId('onedrive-lib-targeting-0'), {
      target: { value: 'graph_group' },
    });

    const save = screen.getByRole('button', { name: /^Save$/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByText(/requires a group/i)).toBeTruthy();
  });

  it('threads the policy orgId into the picker (partner-scoped tech, no ambient auth.orgId)', async () => {
    mockedStatus.mockResolvedValue(true);
    mockedLibraries.mockResolvedValue({ libraries: [], skippedSites: [] });

    render(<OneDriveHelperTab {...baseProps} existingLink={undefined} orgId="org-99" />);

    fireEvent.click(screen.getByTestId('onedrive-add-library-btn'));

    await waitFor(() => expect(mockedStatus).toHaveBeenCalledWith('org-99'));
  });

  it('trims free-text fields on Save; a whitespace-only optional field serializes as null (#2336)', async () => {
    const existingLink: FeatureLink = {
      id: 'link-1',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: {
        kfmSilentOptIn: true,
        tenantAssociationId: null,
        libraries: [
          {
            libraryId: 'tenantId=t1&siteId=s1',
            displayName: 'Marketing Share',
            targetingMode: 'local_ad_group',
            groupName: 'Placeholder',
            hiveScope: 'hkcu',
            enabled: true,
          },
        ],
      },
    };

    render(<OneDriveHelperTab {...baseProps} existingLink={existingLink} />);

    // KFM is on -> tenant association input is visible; pad it with whitespace
    // only, which must collapse to null rather than persist as blank spaces.
    fireEvent.change(screen.getByTestId('onedrive-tenant-association'), {
      target: { value: '   ' },
    });
    // Group name padded with real content on both sides — must be trimmed,
    // not persisted with the surrounding whitespace baked in.
    fireEvent.change(screen.getByTestId('onedrive-lib-groupname-0'), {
      target: { value: '  Domain Admins  ' },
    });

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());

    const [, payload] = saveMock.mock.calls[0] as [
      string | null,
      { inlineSettings: { tenantAssociationId: unknown; libraries: Array<Record<string, unknown>> } },
    ];
    expect(payload.inlineSettings.tenantAssociationId).toBeNull();
    expect(payload.inlineSettings.libraries[0]).toMatchObject({ groupName: 'Domain Admins' });
  });

  it('removing the first of two library rows leaves the second row\'s own values, keyed by rowKey not index (#2336)', () => {
    const existingLink: FeatureLink = {
      id: 'link-1',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: {
        libraries: [
          {
            libraryId: 'tenantId=t1&siteId=s1',
            displayName: 'First Library',
            targetingMode: 'local_ad_group',
            groupName: 'First Group',
            hiveScope: 'hkcu',
            enabled: true,
          },
          {
            libraryId: 'tenantId=t1&siteId=s2',
            displayName: 'Second Library',
            targetingMode: 'local_ad_group',
            groupName: 'Second Group',
            hiveScope: 'hkcu',
            enabled: true,
          },
        ],
      },
    };

    render(<OneDriveHelperTab {...baseProps} existingLink={existingLink} />);

    expect(screen.getByText('First Library')).toBeTruthy();
    expect(screen.getByText('Second Library')).toBeTruthy();

    // Identity, not rendered text, is what distinguishes the two keying
    // strategies. Every input here is controlled, so React re-renders the
    // correct VALUES either way — asserting on text would pass with index keys
    // too. What differs is which DOM node survives: keyed by rowKey, the second
    // library keeps the very node it was already rendered into; keyed by index,
    // React instead reuses the removed first row's node and unmounts the
    // second's, discarding any DOM-local state (focus, selection, scroll) with it.
    const secondRowBefore = screen.getByTestId('onedrive-lib-row-1');
    const secondGroupInputBefore = screen.getByTestId('onedrive-lib-groupname-1');

    fireEvent.click(screen.getByTestId('onedrive-lib-remove-0'));

    expect(screen.queryByText('First Library')).toBeNull();
    expect(screen.getByText('Second Library')).toBeTruthy();
    // The surviving row now renders at DOM index 0 — and must be the SAME node.
    expect(screen.getByTestId('onedrive-lib-row-0')).toBe(secondRowBefore);
    expect(screen.getByTestId('onedrive-lib-groupname-0')).toBe(secondGroupInputBefore);
    expect(
      (screen.getByTestId('onedrive-lib-groupname-0') as HTMLInputElement).value,
    ).toBe('Second Group');
  });

  it('inherited (parentLink only) shows Change for this policy and no direct Save', () => {
    const parentLink: FeatureLink = {
      id: 'parent-link',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: { silentAccountConfig: false },
    };

    render(
      <OneDriveHelperTab {...baseProps} existingLink={undefined} parentLink={parentLink} />,
    );

    expect(screen.getByTestId('feature-tab-change-for-policy')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save$/i })).toBeNull();
  });

  it('opening and closing the library picker does not mark the feature dirty; adding a library does (#12469)', async () => {
    const reporter = vi.fn();
    mockedStatus.mockResolvedValue(true);
    mockedLibraries.mockResolvedValue({ libraries: [graphLib()], skippedSites: [] });
    render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <OneDriveHelperTab {...baseProps} existingLink={undefined} />
      </FeatureDirtyReporterContext.Provider>,
    );

    fireEvent.click(screen.getByTestId('onedrive-add-library-btn'));
    await waitFor(() => expect(screen.getByTestId('onedrive-picker-add-drive-1')).toBeTruthy());
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'fin' } });
    fireEvent.click(screen.getByTestId('onedrive-picker-close'));
    expect(reporter).not.toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByTestId('onedrive-add-library-btn'));
    await waitFor(() => expect(screen.getByTestId('onedrive-picker-add-drive-1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('onedrive-picker-add-drive-1'));
    expect(reporter).toHaveBeenCalledWith(true);
  });

  it('is in the language of the person', async () => {
    await applyLocale('de-DE');
    render(
      <OneDriveHelperTab
        {...baseProps}
        existingLink={{
          id: 'l1', featureType: 'onedrive_helper', featurePolicyId: null,
          inlineSettings: { kfmSilentOptIn: true, libraries: [{ libraryId: 'tenantId=1', displayName: 'Marketing', targetingMode: 'local_ad_group' }] },
        } as never}
      />,
    );
    expect(await screen.findByText('Dateien bei Bedarf')).toBeInTheDocument();
    expect(screen.getByText('Dokumente')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Lokale oder AD-Gruppe' })).toBeInTheDocument();
    expect(screen.getByText(/ist ein Gruppenname erforderlich/)).toBeInTheDocument();
    expect(screen.queryByText(/Files On-Demand|Known Folder Move|Group name|Add library|Tenant association/)).toBeNull();
    await i18n.changeLanguage('en');
  });
});
