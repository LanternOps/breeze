package patching

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// useSoftwareUpdates puts a softwareupdate on the PATH, and nothing else, that
// prints one of the outputs at each run, the last one from then on. The result
// tells how often it ran.
func useSoftwareUpdates(t *testing.T, outputs ...string) func() int {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs a shell script")
	}
	dir := t.TempDir()
	runs := filepath.Join(dir, "runs")
	script := "#!/bin/sh\necho run >> '" + runs + "'\nn=0\nwhile read -r _; do n=$((n+1)); done < '" + runs + "'\ncase $n in\n"
	for i, output := range outputs {
		pattern := fmt.Sprint(i + 1)
		if i == len(outputs)-1 {
			pattern = "*"
		}
		script += fmt.Sprintf("%s) printf '%%s' '%s' ;;\n", pattern, output)
	}
	if err := os.WriteFile(filepath.Join(dir, "softwareupdate"), []byte(script+"esac\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	return func() int {
		log, _ := os.ReadFile(runs)
		return strings.Count(string(log), "run")
	}
}

// softwareupdate does not say that its search for macOS failed. Then the list
// has no macOS update, and that alone is no proof that there is none.
func TestAppleScanWithoutAMacOSUpdateIsChecked(t *testing.T) {
	const macOS, safari, tools = "macOS 27.3.1-26C91", "Safari17.6VenturaAuto-17.6", "Command Line Tools for Xcode 27.3-27.3"
	none := []string{}
	servers := append([]string{appleCatalogServer}, macOSUpdateServers...)
	for _, tc := range []struct {
		name     string
		outputs  []string
		away     []string // servers that do not answer
		want     []string
		complete bool
		runs     int
		reason   string
	}{
		{name: "nothing to install", outputs: []string{suNothing}, want: none, complete: true, runs: 2},
		{name: "a macOS update in the list", outputs: []string{suList27}, away: servers, want: []string{tools, macOS}, complete: true, runs: 1},
		// The first answer after a failed search still comes from that one.
		{name: "macOS only at the second look", outputs: []string{suNothing, suList27}, want: []string{tools, macOS}, complete: true, runs: 2},
		{name: "Safari first, then macOS", outputs: []string{suList14, suList27}, want: []string{tools, macOS}, complete: true, runs: 2},
		{name: "Safari only", outputs: []string{suList14}, want: []string{safari}, complete: true, runs: 2},
		{name: "nothing, macOS servers blocked", outputs: []string{suNothing}, away: macOSUpdateServers, want: none, runs: 1, reason: "updates.cdn-apple.com"},
		{name: "Safari, macOS servers blocked", outputs: []string{suList14}, away: macOSUpdateServers, want: []string{safari}, runs: 1, reason: "updates.cdn-apple.com"},
		// One of the two is enough for the search.
		{name: "one macOS server away", outputs: []string{suNothing}, away: macOSUpdateServers[:1], want: none, complete: true, runs: 2},
		// The agent reaches no server at all, softwareupdate does: a proxy.
		{name: "no server answers the agent", outputs: []string{suNothing}, away: servers, want: none, complete: true, runs: 2},
		{name: "the second look fails", outputs: []string{suList14, suHead + suTimedOut}, want: []string{safari}, runs: 2, reason: "get a response"},
		{name: "nothing, and the second look fails", outputs: []string{suNothing, suHead + suTimedOut}, want: none, runs: 2, reason: "get a response"},
		{name: "a failed first look", outputs: []string{suHead + suOffline}, want: none, runs: 1, reason: "not connected"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runs := useSoftwareUpdates(t, tc.outputs...)
			provider := &AppleSoftwareUpdateProvider{answers: func(server string) bool { return !slices.Contains(tc.away, server) }}
			patches, covered, err := NewPatchManager(provider).ScanWithCoverage()

			got := none
			for _, patch := range patches {
				got = append(got, strings.TrimPrefix(patch.ID, "apple-softwareupdate:"))
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("patches = %q, want %q", got, tc.want)
			}
			if complete := err == nil && len(covered) == 1; complete != tc.complete {
				t.Fatalf("covered = %v, error = %v, want complete = %v", covered, err, tc.complete)
			}
			if err != nil && !strings.Contains(strings.ReplaceAll(err.Error(), "’", "'"), tc.reason) {
				t.Fatalf("error = %q, want it to say %q", err, tc.reason)
			}
			if got := runs(); got != tc.runs {
				t.Fatalf("softwareupdate ran %d times, want %d", got, tc.runs)
			}
		})
	}
}

// Without the check, as in the tests of other packages, nothing is claimed
// about the servers.
func TestAppleScanWithoutTheServerCheck(t *testing.T) {
	useSoftwareUpdates(t, suNothing)
	if patches, err := new(AppleSoftwareUpdateProvider).Scan(); err != nil || len(patches) != 0 {
		t.Fatalf("patches = %v, error = %v, want a complete empty scan", patches, err)
	}
}

func TestAppleServerAnswers(t *testing.T) {
	// Apple's servers refuse this address, which is an answer.
	refuses := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Errorf("method = %s, want HEAD", r.Method)
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	defer refuses.Close()
	if !appleServerAnswers(refuses.URL) {
		t.Error("a server that refuses counts as away")
	}

	// Another host's answer says nothing about this one.
	redirects := httptest.NewServer(http.RedirectHandler("http://127.0.0.1:1/", http.StatusFound))
	defer redirects.Close()
	if !appleServerAnswers(redirects.URL) {
		t.Error("a redirect was followed")
	}

	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	if appleServerAnswers(gone.URL) {
		t.Error("a server that is gone counts as answering")
	}

	// Its certificate is not trusted, as with a firewall that opens TLS.
	untrusted := httptest.NewTLSServer(http.NotFoundHandler())
	untrusted.Config.ErrorLog = nil
	defer untrusted.Close()
	if appleServerAnswers(untrusted.URL) {
		t.Error("a server without a trusted certificate counts as answering")
	}
}

func TestAppleScanFailureIsNotDegraded(t *testing.T) {
	useSoftwareUpdates(t, suNothing, suHead+suOffline)
	patches, err := new(AppleSoftwareUpdateProvider).Scan()
	if _, degraded := errors.AsType[*ScanDegradedError](err); err == nil || degraded || len(patches) != 0 {
		t.Fatalf("patches = %v, error = %v, want a failed scan", patches, err)
	}
}
