package patching

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

// The outputs were taken from choco 2.8 and 1.4 with one installed package. Every
// run ended with exit code 0.
const (
	chocoOneUpdate = "chocolatey-core.extension|1.3.3|1.4.0|false\r\n"

	chocoSourceFailed = "Unable to load the service index for source http://127.0.0.1:9/api/v2/.\r\n" +
		"Connection refused\r\n" +
		"For more information on this issue and guidance in resolving the problem, see https://ch0.co/t/svcidx\r\n" +
		"Unable to connect to source 'http://127.0.0.1:9/api/v2/':\r\n" +
		" Object reference not set to an instance of an object\r\n"

	choco1SourceFailed = "Error retrieving packages from source 'http://127.0.0.1:9/api/v2/':\r\n" +
		" Error: ConnectFailure (Connection refused)\r\n"
)

type fakeChocoProvider struct{ output string }

func (fakeChocoProvider) ID() string   { return "chocolatey" }
func (fakeChocoProvider) Name() string { return "Chocolatey" }
func (p fakeChocoProvider) Scan() ([]AvailablePatch, error) {
	return parseChocoOutdated([]byte(p.output))
}
func (fakeChocoProvider) Install(string) (InstallResult, error)   { return InstallResult{}, nil }
func (fakeChocoProvider) Uninstall(string) error                  { return nil }
func (fakeChocoProvider) GetInstalled() ([]InstalledPatch, error) { return nil, nil }

func TestChocoOutdated(t *testing.T) {
	for _, tc := range []struct {
		name, output string
		want         []string // id@version
		degraded     bool
	}{
		{name: "nothing to upgrade"},
		{name: "one update", output: chocoOneUpdate, want: []string{"chocolatey-core.extension@1.4.0"}},
		{name: "a version that starts with the installed one", output: "nuget|1.3|1.3.1|false\r\n", want: []string{"nuget@1.3.1"}},
		// choco lists a package that no source has with its own version.
		{name: "a package from no source", output: "in-house|2.0.0|2.0.0|false\r\n"},
		{name: "a package from no source beside an update", output: "in-house|2.0.0|2.0.0|false\r\n" + chocoOneUpdate,
			want: []string{"chocolatey-core.extension@1.4.0"}},
		// It does the same with every package when its source gave no answer.
		{name: "source failed", output: chocoSourceFailed + "7zip.install|24.8.0|24.8.0|false\r\n", degraded: true},
		{name: "choco 1, source failed", output: choco1SourceFailed + "7zip.install|24.8.0|24.8.0|false\r\n", degraded: true},
		// With the feature ignoreUnfoundPackagesOnUpgradeOutdated choco leaves out
		// every package it did not find, so that a failed source gives no row.
		{name: "source failed, no row", output: chocoSourceFailed, degraded: true},
		{name: "one of two sources failed", output: chocoSourceFailed + chocoOneUpdate, want: []string{"chocolatey-core.extension@1.4.0"}, degraded: true},
		{name: "choco 1, source failed, no row", output: choco1SourceFailed, degraded: true},
		{name: "choco 1, one of two sources failed", output: choco1SourceFailed + chocoOneUpdate, want: []string{"chocolatey-core.extension@1.4.0"}, degraded: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			patches, covered, err := NewPatchManager(fakeChocoProvider{tc.output}).ScanWithCoverage()
			var got []string
			for _, patch := range patches {
				got = append(got, patch.ID[strings.Index(patch.ID, ":")+1:]+"@"+patch.Version)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("patches = %v, want %v", got, tc.want)
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); degraded != tc.degraded || (err != nil) != tc.degraded {
				t.Fatalf("error = %v, want degraded = %v", err, tc.degraded)
			}
			if (len(covered) == 0) != tc.degraded {
				t.Fatalf("covered = %v, degraded = %v", covered, tc.degraded)
			}
		})
	}
}

func TestChocoSourceErrorHidesCredentials(t *testing.T) {
	_, err := parseChocoOutdated([]byte("Unable to connect to source 'https://user:secret@feed.example/api/v2/':\r\n Forbidden\r\n"))
	if err == nil || strings.Contains(err.Error(), "secret") || !strings.Contains(err.Error(), "https://feed.example/api/v2/") {
		t.Fatalf("error = %v, want the address without its credentials", err)
	}
}
