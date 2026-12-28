package patching

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// Where the texts below come from:
//
//   - suList27 is the output of macOS 27, version numbers aside.
//   - "No new software available." and "Software Update found the following new
//     or updated software:" are fixed English texts of the tool. It does not
//     translate them.
//   - The failure sentences are Apple's own (SUErrorDomain of the SoftwareUpdate
//     framework in macOS 27, and CFNetwork's), with their typographic
//     apostrophe. The tool prints the one that applies in place of a list, in
//     the language of the system, and exits with 0.
//   - suList14 is the same layout with the size unit of macOS 12 to 15.
const (
	suHead = "Software Update Tool\n\nFinding available software\n"

	suNothing = suHead + "No new software available.\n"

	suList27 = suHead + "Software Update found the following new or updated software:\n" +
		"* Label: Command Line Tools for Xcode 27.3-27.3\n" +
		"\tTitle: Command Line Tools for Xcode 27.3, Version: 27.3, Size: 525423KiB, Recommended: YES, \n" +
		"* Label: macOS 27.3.1-26C91\n" +
		"\tTitle: macOS 27.3.1, Version: 27.3.1, Size: 7179539KiB, Recommended: YES, Action: restart, \n"

	suList14 = suHead + "Software Update found the following new or updated software:\n" +
		"* Label: Safari17.6VenturaAuto-17.6\n" +
		"\tTitle: Safari, Version: 17.6, Size: 163840K, Recommended: YES, \n"

	// The layout before macOS 10.15, which the agent does not run on. It has no
	// "Label:", so none of its entries can be read.
	suListOld = suHead + "Software Update found the following new or updated software:\n" +
		"   * Security Update 2020-004-10.14.6\n" +
		"\tSecurity Update 2020-004 (10.14.6), 1673472K [recommended] [restart]\n"

	suOffline     = "Can’t connect to the Apple Software Update server, because you are not connected to the internet.\n"
	suUnreachable = "Can’t connect to the Software Update server (sus.example.com).\n"
	suTimedOut    = "Didn’t get a response from the Apple Software Update server.\n"
	suNoData      = "Can’t load data from the Apple Software Update server.\n"
	suGerman      = "Die Verbindung zum Server für Apple-Softwareupdates kann nicht hergestellt werden, weil keine Internetverbindung besteht.\n"
)

func TestSoftwareUpdateListConfirmed(t *testing.T) {
	for _, tc := range []struct {
		name   string
		output string
		err    error
		want   []string
	}{
		{name: "nothing to install", output: suNothing},
		{name: "nothing to install, exit 2", output: suNothing, err: fakeYumExit(2)},
		{name: "nothing to install, exit 1", output: suNothing, err: fakeYumExit(1)},
		{name: "nothing to install, other case", output: suHead + "NO NEW SOFTWARE AVAILABLE\n"},
		{name: "nothing to install, with a log line of the system before it",
			output: "2026-12-24 10:00:00.123 softwareupdate[4242:1a2b] XType: Using static font registry.\n" + suNothing},
		{name: "updates available, one with a restart", output: suList27,
			want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"}},
		{name: "updates available, older macOS", output: suList14, want: []string{"Safari17.6VenturaAuto-17.6"}},
		// The details of an entry are no message of the tool, whatever they say.
		{name: "an update whose title reads like a failure", output: strings.Replace(suList14, "Title: Safari", "Title: Secure Connection Update", 1),
			want: []string{"Safari17.6VenturaAuto-17.6"}},
		{name: "a second line of details", want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"},
			output: suList27 + "\tThe latest available Background Security Improvement (a) will also be installed\n"},
		{name: "a deferred update", output: strings.Replace(suList27, "Action: restart, \n", "Action: restart, Deferred: YES\n", 1),
			want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			patches, err := softwareUpdateListResult([]byte(tc.output), tc.err)
			if err != nil {
				t.Fatalf("error = %v, want a complete list", err)
			}
			if got := patchIDs(patches); !slices.Equal(got, tc.want) && len(got)+len(tc.want) > 0 {
				t.Fatalf("patches = %v, want %v", got, tc.want)
			}
		})
	}
}

// None of these shows that the Mac is up to date. Taken for a clean scan, each
// would remove its pending updates and show it as fully patched.
func TestSoftwareUpdateListNotConfirmed(t *testing.T) {
	for _, tc := range []struct {
		name     string
		output   string
		err      error
		want     []string
		degraded bool
		message  string
	}{
		{name: "offline", output: suHead + suOffline, message: "not connected to the internet"},
		{name: "offline, exit 1", output: suHead + suOffline, err: fakeYumExit(1), message: "not connected to the internet"},
		{name: "offline, exit 2", output: suHead + suOffline, err: fakeYumExit(2), message: "not connected to the internet"},
		{name: "server of a management profile not reachable", output: suHead + suUnreachable, err: fakeYumExit(2), message: "sus.example.com"},
		{name: "no answer from the server", output: suHead + suTimedOut, message: "get a response"},
		{name: "catalogue not loaded", output: suHead + suNoData, message: "load data"},
		{name: "catalogue timed out", output: suHead + "Timed out while loading data from the Apple Software Update server.\n", message: "Timed out"},
		{name: "secure connection refused", output: suHead + "Can’t establish a secure connection to the Apple Software Update server.\n", message: "secure connection"},
		{name: "untranslated system error", output: suHead + "The operation couldn’t be completed. (SUErrorDomain error 108.)\n", message: "SUErrorDomain error 108"},
		{name: "plain apostrophe", output: suHead + "Can't connect to the Apple Software Update server.\n", message: "connect"},
		{name: "network error", output: suHead + "The Internet connection appears to be offline.\n", message: "appears to be offline"},
		{name: "host not found", output: suHead + "A server with the specified hostname could not be found.\n", message: "hostname"},
		// A failure beside the sentence that there is nothing: not proven.
		{name: "failure and nothing", output: suHead + suOffline + "No new software available.\n", message: "not connected to the internet"},

		{name: "failure beside a list", output: suList27 + suNoData, degraded: true, message: "load data",
			want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"}},
		{name: "list with exit 1", output: suList27, err: fakeYumExit(1), degraded: true, message: "exit status 1",
			want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"}},
		{name: "list with exit 2", output: suList27, err: fakeYumExit(2), degraded: true, message: "exit status 2",
			want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"}},

		{name: "failure in another language", output: suHead + suGerman, degraded: true, message: "keine Internetverbindung"},
		{name: "failure in another language, exit 2", output: suHead + suGerman, err: fakeYumExit(2), message: "keine Internetverbindung"},
		{name: "no output", degraded: true, message: "printed nothing"},
		{name: "no output, exit 2", err: fakeYumExit(2), message: "exit status 2"},
		{name: "stopped after its first lines", output: suHead, degraded: true, message: "neither"},
		{name: "heading without entries", output: suHead + "Software Update found the following new or updated software:\n", degraded: true, message: "neither"},
		{name: "entries that cannot be read", output: suListOld, degraded: true, message: "1 update"},
		{name: "one entry of three that cannot be read", output: suList27 + "* Something Else-1.0\n", degraded: true, message: "1 update",
			want: []string{"Command Line Tools for Xcode 27.3-27.3", "macOS 27.3.1-26C91"}},

		{name: "not started", err: errors.New("fork failed"), message: "fork failed"},
		{name: "stopped by a signal", output: suNothing, err: fakeYumExit(-1), message: "exit status -1"},
		{name: "timed out", output: suNothing, err: context.DeadlineExceeded, message: "deadline"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			patches, err := softwareUpdateListResult([]byte(tc.output), tc.err)
			if err == nil {
				t.Fatalf("patches = %v without an error, want a scan that is not complete", patchIDs(patches))
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); degraded != tc.degraded {
				t.Errorf("degraded = %v, want %v (%v)", degraded, tc.degraded, err)
			}
			if got := patchIDs(patches); !slices.Equal(got, tc.want) && len(got)+len(tc.want) > 0 {
				t.Errorf("patches = %v, want %v", got, tc.want)
			}
			if !strings.Contains(err.Error(), tc.message) {
				t.Errorf("error = %q, want it to contain %q", err, tc.message)
			}
		})
	}
}

// The message goes to the user: no credentials, and only the end of a long output.
func TestSoftwareUpdateListMessage(t *testing.T) {
	for name, output := range map[string]string{
		"known failure":   suHead + "Can’t connect to the Software Update server (https://user:secret@sus.example.com/index.sucatalog).\n",
		"unknown failure": suHead + "Katalog https://user:secret@sus.example.com/index.sucatalog nicht geladen\n",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := softwareUpdateListResult([]byte(output), nil)
			if err == nil || strings.Contains(err.Error(), "secret") || strings.Contains(err.Error(), "user:") {
				t.Fatalf("error = %v, want it without the credentials", err)
			}
			if !strings.Contains(err.Error(), "sus.example.com") {
				t.Fatalf("error = %v, want it to name the server", err)
			}
		})
	}

	_, err := softwareUpdateListResult([]byte(strings.Repeat("x\n", 5000)+strings.Repeat("y", 5000)+" the end"), nil)
	if err == nil || len(err.Error()) > 2*patchDescriptionLimit || !strings.Contains(err.Error(), "the end") {
		t.Fatalf("error = %.200v, want the end of the output only", err)
	}
}

// useSoftwareUpdate puts a softwareupdate on the PATH, and nothing else, that
// prints output and exits with code.
func useSoftwareUpdate(t *testing.T, output string, code int) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs a shell script")
	}
	dir := t.TempDir()
	script := fmt.Sprintf("#!/bin/sh\nprintf '%%s' '%s'\nexit %d\n", output, code)
	if err := os.WriteFile(filepath.Join(dir, "softwareupdate"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
}

func TestAppleSoftwareUpdateScanRunsTheTool(t *testing.T) {
	useSoftwareUpdate(t, suHead+suOffline, 0)
	patches, covered, err := NewPatchManager(new(AppleSoftwareUpdateProvider)).ScanWithCoverage()
	if err == nil || len(patches) != 0 || len(covered) != 0 {
		t.Fatalf("offline: patches = %v, covered = %v, error = %v, want only an error", patches, covered, err)
	}

	useSoftwareUpdate(t, suNothing, 0)
	patches, covered, err = NewPatchManager(new(AppleSoftwareUpdateProvider)).ScanWithCoverage()
	if err != nil || len(patches) != 0 || !slices.Equal(covered, []string{"apple-softwareupdate"}) {
		t.Fatalf("up to date: patches = %v, covered = %v, error = %v, want a covered empty list", patches, covered, err)
	}
}

// An install by title looks the label up in a scan. A scan that is not complete
// still has the label.
func TestResolveLabelUsesAnIncompleteScan(t *testing.T) {
	useSoftwareUpdate(t, suList14+suNoData, 0)
	if got := new(AppleSoftwareUpdateProvider).resolveLabel("Safari"); got != "Safari17.6VenturaAuto-17.6" {
		t.Fatalf("label = %q, want the one in the list", got)
	}
}
