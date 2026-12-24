package heartbeat

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/patching"
)

// useMacUpdateTools puts a softwareupdate that prints list and exits with code,
// and a system_profiler with one recent install or none, on the PATH. Nothing
// else is on it, so the real provider runs against them on any Unix.
func useMacUpdateTools(t *testing.T, list string, code int, history bool) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("needs shell scripts")
	}
	installs := ""
	if history {
		installs = fmt.Sprintf(`{"_name":"Safari","install_version":"26.1","package_source":"package_source_apple","install_date":"%s"}`,
			time.Now().Add(-24*time.Hour).UTC().Format("2006-01-02T15:04:05Z"))
	}
	dir := t.TempDir()
	for name, script := range map[string]string{
		"softwareupdate":  fmt.Sprintf("printf '%%s' '%s'\nexit %d\n", list, code),
		"system_profiler": fmt.Sprintf("printf '%%s' '{\"SPInstallHistoryDataType\":[%s]}'\n", installs),
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
}

// The report of a Mac, from the output of softwareupdate to the upload. The
// server removes the pending updates of every source that a report covers, so a
// scan that failed must never cover the updates of the system.
func TestSendPatchInventoryMacScan(t *testing.T) {
	const (
		head    = "Software Update Tool\n\nFinding available software\n"
		offline = "Can’t connect to the Apple Software Update server, because you are not connected to the internet.\n"
		list    = "Software Update found the following new or updated software:\n" +
			"* Label: Safari26.2-26.2\n\tTitle: Safari, Version: 26.2, Size: 197784K, Recommended: YES, \n"
	)
	for _, tc := range []struct {
		name    string
		output  string
		code    int
		history bool
		// uploaded says that a pending report is sent, with these patches and
		// covered sources.
		uploaded bool
		patches  int
		covered  []string
		retry    bool
	}{
		{name: "up to date", output: head + "No new software available.\n", uploaded: true, covered: []string{"apple"}},
		{name: "update available", output: head + list, uploaded: true, patches: 1, covered: []string{"apple"}},
		{name: "offline, exit 0", output: head + offline, retry: true},
		{name: "offline, exit 2", output: head + offline, code: 2, retry: true},
		{name: "offline, with an install history", output: head + offline, history: true, uploaded: true, covered: []string{}},
		{name: "no result, with an install history", output: head, history: true, uploaded: true, covered: []string{}},
		{name: "list beside a failure", output: head + list + offline, uploaded: true, patches: 1, covered: []string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := &recordedRequests{}
			h := newInventoryHeartbeat(t, rec)
			h.patchMgr = patching.NewPatchManager(patching.NewAppleSoftwareUpdateProvider())
			useMacUpdateTools(t, tc.output, tc.code, tc.history)

			h.sendPatchInventory()

			var pending map[string]any
			for _, req := range rec.all() {
				if strings.HasSuffix(req.path, "/patches/pending") {
					if err := json.Unmarshal(req.body, &pending); err != nil {
						t.Fatalf("pending JSON error = %v", err)
					}
				}
			}
			if uploaded := pending != nil; uploaded != tc.uploaded {
				t.Fatalf("pending report sent = %v, want %v (%v)", uploaded, tc.uploaded, pending)
			}
			if got := retryArmed(h); got != tc.retry {
				t.Fatalf("retry armed = %v, want %v", got, tc.retry)
			}
			if !tc.uploaded {
				return
			}
			if got := coveredOf(t, pending); !slices.Equal(got, tc.covered) {
				t.Fatalf("coveredSources = %v, want %v", got, tc.covered)
			}
			if got := len(pending["patches"].([]any)); got != tc.patches {
				t.Fatalf("patches = %v, want %d", pending["patches"], tc.patches)
			}
		})
	}
}
