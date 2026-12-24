package patching

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

// wuaEnd reads the end of a search the way windows.go does, from a result with
// this ResultCode and these warnings.
func wuaEnd(code int, warnings ...int) wuaSearchEnd {
	return readWUASearchEnd(
		func(property string) (int, error) {
			if property != "ResultCode" {
				return 0, errors.New("unknown property " + property)
			}
			return code, nil
		},
		func() []int { return warnings },
	)
}

func wuaEndUnreadable() wuaSearchEnd {
	return readWUASearchEnd(
		func(string) (int, error) { return 0, errors.New("member not found") },
		func() []int { return nil },
	)
}

// fakeWUAProvider scans as WindowsUpdateProvider.Scan does once the COM search
// is over.
type fakeWUAProvider struct {
	fakeProvider
	result wuaSearchResult
}

func (p *fakeWUAProvider) Scan() ([]AvailablePatch, error) { return p.result.pending() }

var wuaTwoUpdates = []AvailablePatch{{ID: "a1", Title: "Cumulative Update"}, {ID: "b2", Title: "Defender definitions"}}

func TestWindowsUpdateScanOutcome(t *testing.T) {
	const wsusUnreachable = 0x8024402C
	for _, tc := range []struct {
		name    string
		result  wuaSearchResult
		patches []string
		covered bool
		// degraded says the error is a *ScanDegradedError; with neither it nor
		// covered, the scan failed.
		degraded bool
		message  []string
	}{
		// Healthy machines: WUA says that the search succeeded.
		{name: "fully patched", result: wuaSearchResult{end: wuaEnd(2)}, covered: true},
		// The provider left out what it never reports (optional updates, drivers
		// or a feature release the ring blocks) and nothing remained.
		{name: "only excluded updates", result: wuaSearchResult{patches: []AvailablePatch{}, end: wuaEnd(2)}, covered: true},
		{name: "updates available", result: wuaSearchResult{patches: wuaTwoUpdates, end: wuaEnd(2)},
			patches: []string{"windows-update:a1", "windows-update:b2"}, covered: true},

		// One update service answered and another did not: the updates that were
		// found must arrive, and nothing may be cleared.
		{name: "succeeded with errors, updates found", result: wuaSearchResult{patches: wuaTwoUpdates, end: wuaEnd(3, wsusUnreachable)},
			patches: []string{"windows-update:a1", "windows-update:b2"}, degraded: true, message: []string{"with errors", "0x8024402C"}},
		{name: "succeeded with errors, nothing found", result: wuaSearchResult{end: wuaEnd(3)}, degraded: true, message: []string{"with errors"}},
		{name: "failed", result: wuaSearchResult{end: wuaEnd(4, wsusUnreachable)}, message: []string{"result code 4", "0x8024402C"}},
		{name: "aborted", result: wuaSearchResult{end: wuaEnd(5)}, message: []string{"result code 5"}},
		{name: "not started", result: wuaSearchResult{end: wuaEnd(0)}, degraded: true, message: []string{"result code 0"}},
		{name: "still in progress", result: wuaSearchResult{end: wuaEnd(1)}, degraded: true, message: []string{"result code 1"}},
		{name: "a code nobody knows", result: wuaSearchResult{end: wuaEnd(42)}, degraded: true, message: []string{"result code 42"}},
		{name: "code not readable", result: wuaSearchResult{patches: wuaTwoUpdates, end: wuaEndUnreadable()},
			patches: []string{"windows-update:a1", "windows-update:b2"}, degraded: true, message: []string{"member not found"}},

		// An update that WUA returned and the agent could not read is missing
		// from the list, so the list is not the whole one.
		{name: "one update not readable", result: wuaSearchResult{patches: wuaTwoUpdates, unreadable: 1, end: wuaEnd(2)},
			patches: []string{"windows-update:a1", "windows-update:b2"}, degraded: true, message: []string{"1 update"}},
		{name: "no update readable", result: wuaSearchResult{unreadable: 3, end: wuaEnd(2)}, degraded: true, message: []string{"3 updates"}},
		{name: "with errors and not readable", result: wuaSearchResult{unreadable: 2, end: wuaEnd(3)}, degraded: true, message: []string{"with errors", "2 updates"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := &fakeWUAProvider{fakeProvider: fakeProvider{id: "windows-update"}, result: tc.result}
			patches, covered, err := NewPatchManager(provider).ScanWithCoverage()

			if got := patchIDs(patches); !slices.Equal(got, tc.patches) && len(got)+len(tc.patches) > 0 {
				t.Errorf("patches = %v, want %v", got, tc.patches)
			}
			if got := slices.Contains(covered, "windows-update"); got != tc.covered {
				t.Errorf("covered = %v, want %v", got, tc.covered)
			}
			if (err == nil) != tc.covered {
				t.Fatalf("error = %v with covered = %v", err, tc.covered)
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); degraded != tc.degraded {
				t.Errorf("degraded = %v, want %v (error %v)", degraded, tc.degraded, err)
			}
			for _, want := range tc.message {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error = %q, want it to contain %q", err, want)
				}
			}
		})
	}
}

// The installed listing lets the server mark installed updates as gone, so it
// is the whole one only by the same proof. It keeps its items, without an
// error, unless the search failed.
func TestWindowsInstalledListing(t *testing.T) {
	for _, tc := range []struct {
		name     string
		result   wuaSearchResult
		complete bool
		failed   bool
	}{
		{name: "succeeded", result: wuaSearchResult{patches: wuaTwoUpdates, end: wuaEnd(2)}, complete: true},
		{name: "succeeded with errors", result: wuaSearchResult{patches: wuaTwoUpdates, end: wuaEnd(3)}},
		{name: "code not readable", result: wuaSearchResult{patches: wuaTwoUpdates, end: wuaEndUnreadable()}},
		{name: "update not readable", result: wuaSearchResult{patches: wuaTwoUpdates, unreadable: 1, end: wuaEnd(2)}},
		{name: "failed", result: wuaSearchResult{end: wuaEnd(4)}, failed: true},
		{name: "aborted", result: wuaSearchResult{end: wuaEnd(5)}, failed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			list, problem, err := tc.result.installed()
			if tc.failed {
				if err == nil || len(list) != 0 {
					t.Fatalf("installed() = %v, %v, want an error", list, err)
				}
				return
			}
			if err != nil || len(list) != len(wuaTwoUpdates) {
				t.Fatalf("installed() = %v, %v, want the list without an error", list, err)
			}
			if got := problem == ""; got != tc.complete {
				t.Fatalf("complete = %v (%q), want %v", got, problem, tc.complete)
			}
		})
	}
}

// The search before an install, an uninstall or a download asks only failed().
// Code 3 must not count: a machine with one broken update service still
// installs what the others offer.
func TestWindowsUpdateSearchFailedOnlyOnFailedAndAborted(t *testing.T) {
	for code, want := range map[int]bool{0: false, 1: false, 2: false, 3: false, 4: true, 5: true, 42: false} {
		if got := wuaEnd(code).failed() != nil; got != want {
			t.Errorf("failed() with code %d = %v, want %v", code, got, want)
		}
	}
	if err := wuaEndUnreadable().failed(); err != nil {
		t.Errorf("failed() with an unreadable code = %v, want nil", err)
	}
}

func TestWUASearchWarningsReadOnlyWhenNeeded(t *testing.T) {
	reads := 0
	end := readWUASearchEnd(
		func(string) (int, error) { return 2, nil },
		func() []int { reads++; return nil },
	)
	if reads != 0 || end.problem() != "" {
		t.Fatalf("a clean search read its warnings %d times, problem %q", reads, end.problem())
	}

	// The same failing service can be listed for every part of the search.
	msg := wuaEnd(3, 0x8024402C, 0x8024402C, 0, 0x80072EE2, 0x80240438, 0x80244022, 0x8024401C).problem()
	if strings.Count(msg, "0x8024402C") != 1 || strings.Contains(msg, "0x00000000") || strings.Count(msg, "0x") != 3 {
		t.Fatalf("problem = %q, want three different error codes", msg)
	}
	// A code read as a signed 32-bit value is the same code.
	if msg := wuaEnd(3, -2145107924).problem(); !strings.Contains(msg, "0x8024402C") {
		t.Fatalf("problem = %q, want the signed code as 0x8024402C", msg)
	}
}
