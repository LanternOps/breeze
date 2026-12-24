package heartbeat

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/parked"
	"github.com/breeze-rmm/agent/internal/patching"
)

// A patch scan that finds nothing is still a result: the server learns that the
// device was scanned, and marks the pending rows it no longer lists.

// emptyScanProvider is a provider whose pending scan has a chosen outcome.
type emptyScanProvider struct {
	installedFakeProvider
	scanErr error
}

func (p *emptyScanProvider) Scan() ([]patching.AvailablePatch, error) { return nil, p.scanErr }

func linuxInstalled() []patching.InstalledPatch {
	return []patching.InstalledPatch{{ID: "openssl", Title: "openssl", Version: "3.0"}}
}

func (r *recordedRequests) all() []patchInventoryRequest {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.reqs)
}

func retryArmed(h *Heartbeat) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return !h.nextPatchRetryAt.IsZero()
}

func TestSendPatchInventoryReportsAnEmptyLinuxScan(t *testing.T) {
	for _, provider := range []string{"apt", "yum"} {
		t.Run(provider, func(t *testing.T) {
			rec := &recordedRequests{}
			h := newInventoryHeartbeat(t, rec)
			// Installed packages are listed, and dropped before the upload.
			h.patchMgr = patching.NewPatchManager(&emptyScanProvider{
				installedFakeProvider: installedFakeProvider{id: provider, installed: linuxInstalled()},
			})
			// An earlier failure's retry is cleared by the delivered report.
			h.recordPatchSendOutcome(false)

			h.sendPatchInventory()

			reqs := rec.all()
			if len(reqs) != 1 {
				t.Fatalf("got %d uploads, want exactly the pending one", len(reqs))
			}
			if want := "/api/v1/agents/agent-1/patches/pending"; reqs[0].path != want {
				t.Fatalf("path = %q, want %q", reqs[0].path, want)
			}
			// The API refuses a null list.
			if !strings.Contains(string(reqs[0].body), `"patches":[]`) {
				t.Fatalf("patches must serialize as an empty array, got %s", reqs[0].body)
			}
			var payload map[string]any
			if err := json.Unmarshal(reqs[0].body, &payload); err != nil {
				t.Fatalf("pending JSON error = %v", err)
			}
			if payload["full"] != true {
				t.Fatalf("full = %#v, want true", payload["full"])
			}
			if got := coveredOf(t, payload); !slices.Equal(got, []string{"linux"}) {
				t.Fatalf("coveredSources = %v, want [linux]", got)
			}
			if _, ok := payload["source"]; ok {
				t.Fatalf("source = %#v, want omitted on a full scan", payload["source"])
			}
			if retryArmed(h) {
				t.Fatal("a delivered report must clear the retry")
			}
		})
	}
}

func TestSendPatchInventoryEmptyScanNotReported(t *testing.T) {
	linux := func(scanErr, installedErr error) *patching.PatchManager {
		return patching.NewPatchManager(&emptyScanProvider{
			installedFakeProvider: installedFakeProvider{id: "apt", installedErr: installedErr},
			scanErr:               scanErr,
		})
	}
	for _, tc := range []struct {
		name  string
		mgr   *patching.PatchManager
		retry bool
	}{
		{name: "provider failed", mgr: linux(errors.New("apt list failed"), nil), retry: true},
		{name: "stale package index", mgr: linux(&patching.ScanDegradedError{Err: errors.New("mirror unreachable")}, nil), retry: true},
		{name: "installed listing failed", mgr: linux(nil, errors.New("dpkg-query failed")), retry: true},
		{name: "another provider failed beside a clean one", mgr: patching.NewPatchManager(
			&emptyScanProvider{installedFakeProvider: installedFakeProvider{id: "apt"}},
			&emptyScanProvider{
				installedFakeProvider: installedFakeProvider{id: "chocolatey", installedErr: errors.New("choco list failed")},
				scanErr:               errors.New("choco outdated failed"),
			},
		), retry: true},
		{name: "every provider skipped", mgr: linux(patching.ErrScanSkipped, nil)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := &recordedRequests{}
			h := newInventoryHeartbeat(t, rec)
			h.patchMgr = tc.mgr

			h.sendPatchInventory()

			if reqs := rec.all(); len(reqs) != 0 {
				t.Fatalf("got %d uploads (%s), want none", len(reqs), reqs[0].body)
			}
			if got := retryArmed(h); got != tc.retry {
				t.Fatalf("retry armed = %v, want %v", got, tc.retry)
			}
		})
	}
}

// Which empty results are worth an upload. Without per-source coverage the
// server would sweep every source, so the collector path never sends one.
func TestReportsEmptyPatchScan(t *testing.T) {
	for _, tc := range []struct {
		name    string
		covered []string
		err     error
		want    bool
	}{
		{name: "covered source", covered: []string{"linux"}, want: true},
		{name: "covered source, but an error", covered: []string{"microsoft"}, err: errors.New("winget failed")},
		{name: "no covered source", covered: []string{}},
		{name: "no provider: collector path", covered: nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := reportsEmptyPatchScan(tc.covered, tc.err); got != tc.want {
				t.Fatalf("reportsEmptyPatchScan(%v, %v) = %v, want %v", tc.covered, tc.err, got, tc.want)
			}
		})
	}
}

// With no provider the older collector path runs. On a machine where it finds
// nothing there is no upload; where it finds something it uploads as before,
// and never with a coverage claim.
func TestSendPatchInventoryWithoutProviderClaimsNoCoverage(t *testing.T) {
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)
	h.patchMgr = patching.NewPatchManager()

	h.sendPatchInventory()

	for _, req := range rec.all() {
		var payload map[string]any
		if err := json.Unmarshal(req.body, &payload); err != nil {
			t.Fatalf("JSON error = %v", err)
		}
		if _, ok := payload["coveredSources"]; ok {
			t.Fatalf("%s claims coverage without a provider: %s", req.path, req.body)
		}
		if patches, ok := payload["patches"].([]any); ok && len(patches) == 0 {
			if installed, _ := rec.installedPayload(t); installed == nil {
				t.Fatalf("empty report uploaded without a provider: %s", req.body)
			}
		}
	}
}

func TestSendPatchInventoryEmptyScanUploadFailureArmsRetry(t *testing.T) {
	uploads := 0
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_, _ = io.Copy(io.Discard, req.Body)
		uploads++
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(ts.Close)
	h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", ServerURL: ts.URL, AuthToken: "token"}, "0.1.0", nil, nil)
	h.retryCfg = httputil.RetryConfig{MaxRetries: 0}
	h.patchMgr = patching.NewPatchManager(&emptyScanProvider{installedFakeProvider: installedFakeProvider{id: "apt"}})

	h.sendPatchInventory()

	if uploads != 1 {
		t.Fatalf("uploads = %d, want 1", uploads)
	}
	if !retryArmed(h) {
		t.Fatal("a failed upload of an empty report must arm the retry")
	}
}

func TestSendPatchInventoryEmptyScanParkedSendsNothing(t *testing.T) {
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)
	h.patchMgr = patching.NewPatchManager(&emptyScanProvider{installedFakeProvider: installedFakeProvider{id: "apt"}})
	st := parked.New()
	h.SetParkedState(st)
	st.ObserveBeat(true)

	h.sendPatchInventory()

	if reqs := rec.all(); len(reqs) != 0 {
		t.Fatalf("got %d uploads while parked, want none", len(reqs))
	}
	if retryArmed(h) {
		t.Fatal("a parked device must not arm a retry")
	}
}
