package heartbeat

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/patching"
)

// scanProvider is a provider whose scan has a chosen result.
type scanProvider struct {
	installedFakeProvider
	found   []patching.AvailablePatch
	scanErr error
}

func (p *scanProvider) Scan() ([]patching.AvailablePatch, error) { return p.found, p.scanErr }

func scanCommand(source string) Command {
	payload := map[string]any{}
	if source != "" {
		payload["source"] = source
	}
	return Command{ID: "cmd-1", Type: "patch_scan", Payload: payload}
}

// pendingUploads are the pending reports that were sent.
func pendingUploads(t *testing.T, rec *recordedRequests) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, req := range rec.all() {
		if !strings.HasSuffix(req.path, "/patches/pending") {
			continue
		}
		var payload map[string]any
		if err := json.Unmarshal(req.body, &payload); err != nil {
			t.Fatalf("pending JSON error = %v", err)
		}
		out = append(out, payload)
	}
	return out
}

// A requested scan that could not look at the updates of the operating system
// fails, whatever else it has: the device page shows only the status, and
// "completed" without pending updates reads as up to date.
func TestPatchScanCommandFailsWithoutTheSystemsUpdates(t *testing.T) {
	failed := errors.New("search failed: 0x8024402C")
	oneUpdate := []patching.AvailablePatch{{ID: "x1", Title: "x"}}
	installed := []patching.InstalledPatch{{ID: "KB1", Title: "KB1"}}
	for _, tc := range []struct {
		name      string
		providers []patching.PatchProvider
		want      string
	}{
		{name: "Windows Update failed, installed updates listed", want: "failed", providers: []patching.PatchProvider{
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "windows-update", installed: installed}, scanErr: failed}}},
		{name: "Windows Update failed, a package manager found an update", want: "failed", providers: []patching.PatchProvider{
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "windows-update"}, scanErr: failed},
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "chocolatey"}, found: oneUpdate}}},
		{name: "only a package manager failed", want: "completed", providers: []patching.PatchProvider{
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "windows-update"}, found: oneUpdate},
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "chocolatey"}, scanErr: failed}}},
		{name: "a package manager was skipped", want: "completed", providers: []patching.PatchProvider{
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "windows-update"}},
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "winget"}, scanErr: patching.ErrScanSkipped}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := &recordedRequests{}
			h := newInventoryHeartbeat(t, rec)
			h.patchMgr = patching.NewPatchManager(tc.providers...)

			res := handlePatchScan(h, scanCommand(""))
			if res.Status != tc.want {
				t.Fatalf("status = %q (error %q), want %q", res.Status, res.Error, tc.want)
			}
			if tc.want == "failed" && !strings.Contains(res.Error, failed.Error()) {
				t.Fatalf("error = %q, want the reason", res.Error)
			}
			if len(pendingUploads(t, rec)) != 1 {
				t.Fatal("what the scan did find was not sent")
			}
		})
	}
}

// A Mac has almost always installed something in the last 90 days.
func TestPatchScanCommandOnAMacWithoutItsUpdateServer(t *testing.T) {
	const offline = "Can’t connect to the Apple Software Update server, because you are not connected to the internet.\n"
	for _, source := range []string{"", "apple"} {
		rec := &recordedRequests{}
		h := newInventoryHeartbeat(t, rec)
		h.patchMgr = patching.NewPatchManager(patching.NewAppleSoftwareUpdateProvider())
		useMacUpdateTools(t, "Software Update Tool\n\nFinding available software\n"+offline, 0, true)

		res := handlePatchScan(h, scanCommand(source))
		if res.Status != "failed" || !strings.Contains(res.Error, "not connected to the internet") {
			t.Errorf("source %q: status = %q, error = %q, want a failure with the reason", source, res.Status, res.Error)
		}
	}
}

// The device page scans one source. When that scan may have missed something,
// what it found is sent in a report that covers nothing, so that the server
// removes nothing, and the command fails with the reason.
func TestPatchScanCommandForOneSource(t *testing.T) {
	degraded := &patching.ScanDegradedError{Err: errors.New("result code 3, 0x8024402C")}
	windows := func(err error) patching.PatchProvider {
		return &scanProvider{installedFakeProvider: installedFakeProvider{id: "windows-update"},
			found: []patching.AvailablePatch{{ID: "a1", Title: "Cumulative Update"}}, scanErr: err}
	}
	choco := func(err error) patching.PatchProvider {
		return &scanProvider{installedFakeProvider: installedFakeProvider{id: "chocolatey"},
			found: []patching.AvailablePatch{{ID: "git", Title: "git"}}, scanErr: err}
	}

	t.Run("incomplete", func(t *testing.T) {
		rec := &recordedRequests{}
		h := newInventoryHeartbeat(t, rec)
		h.patchMgr = patching.NewPatchManager(windows(degraded), choco(nil))
		res := handlePatchScan(h, scanCommand("microsoft"))
		if res.Status != "failed" || !strings.Contains(res.Error, "0x8024402C") {
			t.Fatalf("status = %q, error = %q, want a failure with the reason", res.Status, res.Error)
		}
		uploads := pendingUploads(t, rec)
		if len(uploads) != 1 {
			t.Fatalf("%d pending reports, want the updates that were found", len(uploads))
		}
		if _, targeted := uploads[0]["source"]; targeted || uploads[0]["full"] != true || !slices.Equal(coveredOf(t, uploads[0]), []string{}) {
			t.Fatalf("report = %v, want one that covers no source", uploads[0])
		}
		items := uploads[0]["patches"].([]any)
		if len(items) != 1 || items[0].(map[string]any)["source"] != "microsoft" {
			t.Fatalf("patches = %v, want the one of the requested source", items)
		}
	})

	t.Run("another source is incomplete", func(t *testing.T) {
		rec := &recordedRequests{}
		h := newInventoryHeartbeat(t, rec)
		h.patchMgr = patching.NewPatchManager(windows(nil), choco(degraded))
		res := handlePatchScan(h, scanCommand("microsoft"))
		if res.Status != "completed" {
			t.Fatalf("status = %q, error = %q, want a completed scan of the requested source", res.Status, res.Error)
		}
		if uploads := pendingUploads(t, rec); len(uploads) != 1 || uploads[0]["source"] != "microsoft" {
			t.Fatalf("reports = %v, want one for the requested source", uploads)
		}
	})

	t.Run("the operating system was not scanned", func(t *testing.T) {
		rec := &recordedRequests{}
		h := newInventoryHeartbeat(t, rec)
		h.patchMgr = patching.NewPatchManager(
			&scanProvider{installedFakeProvider: installedFakeProvider{id: "windows-update"}, scanErr: errors.New("search failed")}, choco(nil))
		res := handlePatchScan(h, scanCommand("third_party"))
		if res.Status != "completed" {
			t.Fatalf("status = %q, error = %q, want a completed scan of the requested source", res.Status, res.Error)
		}
	})
}
