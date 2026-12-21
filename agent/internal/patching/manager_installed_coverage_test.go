package patching

import (
	"errors"
	"slices"
	"testing"
)

// installedCoverageProvider is a fakeProvider whose installed listing can fail,
// degrade or be skipped, and which may or may not claim to list everything
// installed (#14480).
type installedCoverageProvider struct {
	fakeProvider
	installedErr error
	complete     bool
}

func (p *installedCoverageProvider) GetInstalled() ([]InstalledPatch, error) {
	return p.installed, p.installedErr
}

func (p *installedCoverageProvider) GetInstalledWithCompleteness() ([]InstalledPatch, bool, error) {
	return p.installed, p.complete, p.installedErr
}

func TestPatchManagerGetInstalledWithCoverage(t *testing.T) {
	one := []InstalledPatch{{ID: "x", Title: "X"}}
	tests := []struct {
		name          string
		providers     []PatchProvider
		wantInstalled int
		wantCovered   []string
		wantErr       bool
	}{
		{
			name: "complete listers that succeed are covered",
			providers: []PatchProvider{
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "windows-update", installed: one}, complete: true},
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "winget", installed: nil}, complete: true},
			},
			wantInstalled: 1,
			wantCovered:   []string{"windows-update", "winget"},
		},
		{
			name: "an incomplete run, or a provider that never lists everything, is not covered",
			providers: []PatchProvider{
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "apple-softwareupdate", installed: one}, complete: false},
				&fakeProvider{id: "apt", installed: one},
			},
			wantInstalled: 2,
			wantCovered:   []string{},
		},
		{
			name: "a failed listing is not covered and its error is returned",
			providers: []PatchProvider{
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "windows-update"}, installedErr: errors.New("wua down"), complete: true},
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "winget", installed: one}, complete: true},
			},
			wantInstalled: 1,
			wantCovered:   []string{"winget"},
			wantErr:       true,
		},
		{
			name: "a degraded listing keeps its items but is not covered",
			providers: []PatchProvider{
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "windows-update", installed: one}, installedErr: &ScanDegradedError{Err: errors.New("2 unreadable")}, complete: true},
			},
			wantInstalled: 1,
			wantCovered:   []string{},
			wantErr:       true,
		},
		{
			name: "a skipped listing is not covered and is not an error",
			providers: []PatchProvider{
				&installedCoverageProvider{fakeProvider: fakeProvider{id: "winget"}, installedErr: ErrScanSkipped, complete: true},
			},
			wantInstalled: 0,
			wantCovered:   []string{},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			mgr := NewPatchManager(tt.providers...)
			installed, covered, err := mgr.GetInstalledWithCoverage()
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tt.wantErr)
			}
			if len(installed) != tt.wantInstalled {
				t.Fatalf("installed = %d items, want %d", len(installed), tt.wantInstalled)
			}
			if covered == nil {
				t.Fatal("covered = nil, want a non-nil slice")
			}
			if !slices.Equal(covered, tt.wantCovered) {
				t.Fatalf("covered = %v, want %v", covered, tt.wantCovered)
			}
		})
	}
}

func TestPatchManagerGetInstalledKeepsItemsOfADegradedListing(t *testing.T) {
	mgr := NewPatchManager(&installedCoverageProvider{
		fakeProvider: fakeProvider{id: "windows-update", installed: []InstalledPatch{{ID: "x"}}},
		installedErr: &ScanDegradedError{Err: errors.New("1 unreadable")},
		complete:     true,
	})
	installed, err := mgr.GetInstalled()
	if err == nil {
		t.Fatal("want the degraded error")
	}
	if len(installed) != 1 || installed[0].ID != "windows-update:x" {
		t.Fatalf("installed = %+v, want the decorated item", installed)
	}
}
