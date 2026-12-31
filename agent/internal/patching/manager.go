package patching

import (
	"errors"
	"fmt"
	"strings"
)

const patchIDSeparator = ":"

// PatchManager coordinates patch providers.
type PatchManager struct {
	providers     []PatchProvider
	providerIndex map[string]PatchProvider
}

// NewPatchManager creates a PatchManager with the given providers.
func NewPatchManager(providers ...PatchProvider) *PatchManager {
	index := make(map[string]PatchProvider, len(providers))
	for _, provider := range providers {
		index[provider.ID()] = provider
	}

	return &PatchManager{
		providers:     providers,
		providerIndex: index,
	}
}

// SetFeatureUpdatePolicy hands the ring's Windows feature-release decision to
// every provider that filters on it (FeatureUpdatePolicySetter). Providers
// without the method are left alone.
func (m *PatchManager) SetFeatureUpdatePolicy(policy FeatureUpdatePolicy) {
	for _, provider := range m.providers {
		if setter, ok := provider.(FeatureUpdatePolicySetter); ok {
			setter.SetFeatureUpdatePolicy(policy)
		}
	}
}

// SetAutoAcceptLicenseTerms hands the patch policy's license terms decision to
// every provider that takes it (LicenseTermsSetter).
func (m *PatchManager) SetAutoAcceptLicenseTerms(accept bool) {
	for _, provider := range m.providers {
		if setter, ok := provider.(LicenseTermsSetter); ok {
			setter.SetAutoAcceptLicenseTerms(accept)
		}
	}
}

// Scan aggregates available patches from all providers.
func (m *PatchManager) Scan() ([]AvailablePatch, error) {
	patches, _, err := m.ScanWithCoverage()
	return patches, err
}

// ScanWithCoverage aggregates available patches from all providers and also
// reports which provider IDs actually scanned. A provider that returned
// ErrScanSkipped (couldn't run, e.g. winget without a user helper session) or
// failed with an error is NOT covered: its previously reported patches must
// not be treated as gone just because this scan didn't include them (#2217).
// A provider that returned *ScanDegradedError contributes the patches it found
// but is likewise not covered, and its error is returned (#13263).
func (m *PatchManager) ScanWithCoverage() ([]AvailablePatch, []string, error) {
	var patches []AvailablePatch
	covered := make([]string, 0, len(m.providers))
	var errs []error

	for _, provider := range m.providers {
		providerPatches, err := provider.Scan()
		if errors.Is(err, ErrScanSkipped) {
			continue
		}
		var degraded *ScanDegradedError
		if errors.As(err, &degraded) {
			// Report what was found, but do not count the provider as
			// covered and keep the error with the result (#13263).
			errs = append(errs, fmt.Errorf("%s %w", provider.ID(), err))
			patches = append(patches, m.decorateAvailable(provider.ID(), providerPatches)...)
			continue
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("%s scan failed: %w", provider.ID(), err))
			continue
		}

		covered = append(covered, provider.ID())
		patches = append(patches, m.decorateAvailable(provider.ID(), providerPatches)...)
	}

	if len(patches) == 0 && len(errs) > 0 {
		return nil, covered, errors.Join(errs...)
	}

	return patches, covered, errors.Join(errs...)
}

// Install installs a patch by ID.
func (m *PatchManager) Install(patchID string) (InstallResult, error) {
	return m.InstallWithHook(patchID, nil)
}

// BeforeInstallFunc is called once per patch immediately before a provider
// mutates the system for it — after the provider's own "already installed /
// no longer offered" detection and any download. category is the provider's
// normalized category for the update ("definitions", "security", ...), or ""
// when the provider does not know it. #4609 W07 takes its System Restore
// checkpoint here.
type BeforeInstallFunc func(category string)

// HookedInstaller is implemented by providers that can call a
// BeforeInstallFunc at their true mutation boundary (WindowsUpdateProvider).
type HookedInstaller interface {
	InstallWithHook(patchID string, before BeforeInstallFunc) (InstallResult, error)
}

// InstallWithHook is Install with a before-mutation hook. A provider that
// implements HookedInstaller calls it itself (and not at all for a patch it
// skips); any other provider gets it called with an empty category
// immediately before its Install. A nil hook is plain Install.
func (m *PatchManager) InstallWithHook(patchID string, before BeforeInstallFunc) (InstallResult, error) {
	providerID, localID, err := m.splitPatchID(patchID)
	if err != nil {
		return InstallResult{}, err
	}

	provider, ok := m.providerIndex[providerID]
	if !ok {
		return InstallResult{}, fmt.Errorf("unknown patch provider: %s", providerID)
	}

	var result InstallResult
	if hooked, ok := provider.(HookedInstaller); ok && before != nil {
		result, err = hooked.InstallWithHook(localID, before)
	} else {
		if before != nil {
			before("")
		}
		result, err = provider.Install(localID)
	}
	// A provider's result is kept on error too, ids normalised, so structured
	// detail it filled in is not lost (#14130). Callers that only read err
	// are unaffected.
	if result.Provider == "" {
		result.Provider = providerID
	}
	if result.PatchID == "" {
		result.PatchID = m.formatPatchID(providerID, localID)
	} else if !strings.HasPrefix(result.PatchID, providerID+patchIDSeparator) {
		result.PatchID = m.formatPatchID(providerID, result.PatchID)
	}

	return result, err
}

// Uninstall removes a patch by ID.
func (m *PatchManager) Uninstall(patchID string) error {
	providerID, localID, err := m.splitPatchID(patchID)
	if err != nil {
		return err
	}

	provider, ok := m.providerIndex[providerID]
	if !ok {
		return fmt.Errorf("unknown patch provider: %s", providerID)
	}

	return provider.Uninstall(localID)
}

// GetInstalled aggregates installed patches from all providers, without the
// coverage (see GetInstalledWithCoverage: a provider whose listing is skipped
// with ErrScanSkipped contributes nothing and no error).
func (m *PatchManager) GetInstalled() ([]InstalledPatch, error) {
	installed, _, err := m.GetInstalledWithCoverage()
	return installed, err
}

// GetInstalledWithCoverage aggregates installed patches from all providers and
// also reports which provider IDs produced a complete listing this run
// (#14480): the provider implements CompleteInstalledLister and its listing
// came back complete with no error. A provider without that interface, an
// incomplete run, and a failed, skipped (ErrScanSkipped) or degraded
// (*ScanDegradedError) listing are not covered; a degraded one still
// contributes the items it found, and its error is returned. The covered
// slice is never nil.
func (m *PatchManager) GetInstalledWithCoverage() ([]InstalledPatch, []string, error) {
	var installed []InstalledPatch
	covered := make([]string, 0, len(m.providers))
	var errs []error

	for _, provider := range m.providers {
		var providerInstalled []InstalledPatch
		var complete bool
		var err error
		if lister, ok := provider.(CompleteInstalledLister); ok {
			providerInstalled, complete, err = lister.GetInstalledWithCompleteness()
		} else {
			providerInstalled, err = provider.GetInstalled()
		}
		if errors.Is(err, ErrScanSkipped) {
			continue
		}
		if _, degraded := errors.AsType[*ScanDegradedError](err); degraded {
			errs = append(errs, fmt.Errorf("%s installed %w", provider.ID(), err))
			installed = append(installed, m.decorateInstalled(provider.ID(), providerInstalled)...)
			continue
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("%s installed scan failed: %w", provider.ID(), err))
			continue
		}

		if complete {
			covered = append(covered, provider.ID())
		}
		installed = append(installed, m.decorateInstalled(provider.ID(), providerInstalled)...)
	}

	if len(installed) == 0 && len(errs) > 0 {
		return nil, covered, errors.Join(errs...)
	}

	return installed, covered, errors.Join(errs...)
}

func (m *PatchManager) splitPatchID(patchID string) (string, string, error) {
	if patchID == "" {
		return "", "", fmt.Errorf("patch ID is required")
	}

	if strings.Contains(patchID, patchIDSeparator) {
		parts := strings.SplitN(patchID, patchIDSeparator, 2)
		if len(parts) == 2 && parts[0] != "" && parts[1] != "" {
			return parts[0], parts[1], nil
		}
	}

	if len(m.providers) == 1 {
		return m.providers[0].ID(), patchID, nil
	}

	return "", "", fmt.Errorf("patch ID %q must be prefixed with provider ID", patchID)
}

func (m *PatchManager) decorateAvailable(providerID string, patches []AvailablePatch) []AvailablePatch {
	decorated := make([]AvailablePatch, 0, len(patches))
	for _, patch := range patches {
		patch.Provider = providerID
		patch.ID = m.formatPatchID(providerID, patch.ID)
		decorated = append(decorated, patch)
	}
	return decorated
}

func (m *PatchManager) decorateInstalled(providerID string, patches []InstalledPatch) []InstalledPatch {
	decorated := make([]InstalledPatch, 0, len(patches))
	for _, patch := range patches {
		patch.Provider = providerID
		patch.ID = m.formatPatchID(providerID, patch.ID)
		decorated = append(decorated, patch)
	}
	return decorated
}

func (m *PatchManager) formatPatchID(providerID, patchID string) string {
	if patchID == "" {
		return ""
	}
	if strings.HasPrefix(patchID, providerID+patchIDSeparator) {
		return patchID
	}
	return providerID + patchIDSeparator + patchID
}

// RegisterProvider adds a provider to the manager after construction.
// This supports providers that depend on runtime state (e.g. session broker).
func (m *PatchManager) RegisterProvider(provider PatchProvider) {
	m.providers = append(m.providers, provider)
	m.providerIndex[provider.ID()] = provider
}

// GetProvider returns a provider by ID.
func (m *PatchManager) GetProvider(providerID string) (PatchProvider, bool) {
	p, ok := m.providerIndex[providerID]
	return p, ok
}

// DownloadPatches downloads patches by their composite IDs, using DownloadableProvider
// if the underlying provider supports it.
func (m *PatchManager) DownloadPatches(patchIDs []string, progress ProgressCallback) ([]DownloadResult, error) {
	// Group patches by provider
	groups := make(map[string][]string)
	for _, patchID := range patchIDs {
		providerID, localID, err := m.splitPatchID(patchID)
		if err != nil {
			return nil, err
		}
		groups[providerID] = append(groups[providerID], localID)
	}

	var results []DownloadResult
	for providerID, localIDs := range groups {
		provider, ok := m.providerIndex[providerID]
		if !ok {
			for _, id := range localIDs {
				results = append(results, DownloadResult{
					PatchID: m.formatPatchID(providerID, id),
					Success: false,
					Message: fmt.Sprintf("unknown provider: %s", providerID),
				})
			}
			continue
		}

		downloadable, ok := provider.(DownloadableProvider)
		if !ok {
			for _, id := range localIDs {
				results = append(results, DownloadResult{
					PatchID: m.formatPatchID(providerID, id),
					Success: false,
					Message: fmt.Sprintf("provider %s does not support download", providerID),
				})
			}
			continue
		}

		providerResults, err := downloadable.Download(localIDs, progress)
		if err != nil {
			for _, id := range localIDs {
				results = append(results, DownloadResult{
					PatchID: m.formatPatchID(providerID, id),
					Success: false,
					Message: err.Error(),
				})
			}
			continue
		}

		// Decorate results with full patch IDs
		for _, r := range providerResults {
			r.PatchID = m.formatPatchID(providerID, r.PatchID)
			results = append(results, r)
		}
	}

	return results, nil
}

// ProviderIDs returns the registered provider IDs in order.
func (m *PatchManager) ProviderIDs() []string {
	ids := make([]string, 0, len(m.providers))
	for _, provider := range m.providers {
		ids = append(ids, provider.ID())
	}
	return ids
}

// HasProvider reports whether the provider is registered.
func (m *PatchManager) HasProvider(providerID string) bool {
	_, ok := m.providerIndex[providerID]
	return ok
}

// DefaultProviderID returns the first registered provider ID.
func (m *PatchManager) DefaultProviderID() string {
	if len(m.providers) == 0 {
		return ""
	}
	return m.providers[0].ID()
}
