package heartbeat

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/patching"
)

// #14480: the installed upload says when it is a complete listing, and for
// which sources, so the API can mark installed rows it no longer lists missing.

type installedFakeProvider struct {
	id           string
	installed    []patching.InstalledPatch
	installedErr error
	complete     bool
}

func (p *installedFakeProvider) ID() string                               { return p.id }
func (p *installedFakeProvider) Name() string                             { return p.id }
func (p *installedFakeProvider) Scan() ([]patching.AvailablePatch, error) { return nil, nil }
func (p *installedFakeProvider) Uninstall(string) error                   { return nil }
func (p *installedFakeProvider) GetInstalled() ([]patching.InstalledPatch, error) {
	return p.installed, p.installedErr
}
func (p *installedFakeProvider) GetInstalledWithCompleteness() ([]patching.InstalledPatch, bool, error) {
	return p.installed, p.complete, p.installedErr
}
func (p *installedFakeProvider) Install(string) (patching.InstallResult, error) {
	return patching.InstallResult{}, nil
}

type recordedRequests struct {
	mu   sync.Mutex
	reqs []patchInventoryRequest
}

func (r *recordedRequests) server(t *testing.T) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, err := io.ReadAll(req.Body)
		if err != nil {
			t.Errorf("ReadAll() error = %v", err)
		}
		r.mu.Lock()
		r.reqs = append(r.reqs, patchInventoryRequest{path: req.URL.Path, body: body})
		r.mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(ts.Close)
	return ts
}

func (r *recordedRequests) installedPayload(t *testing.T) (map[string]any, string) {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, req := range r.reqs {
		if strings.HasSuffix(req.path, "/patches/installed") {
			var payload map[string]any
			if err := json.Unmarshal(req.body, &payload); err != nil {
				t.Fatalf("installed JSON error = %v", err)
			}
			return payload, string(req.body)
		}
	}
	return nil, ""
}

func newInventoryHeartbeat(t *testing.T, rec *recordedRequests) *Heartbeat {
	t.Helper()
	ts := rec.server(t)
	h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", ServerURL: ts.URL, AuthToken: "token"}, "0.1.0", nil, nil)
	h.retryCfg = httputil.RetryConfig{MaxRetries: 0}
	return h
}

func coveredOf(t *testing.T, payload map[string]any) []string {
	t.Helper()
	raw, ok := payload["coveredSources"].([]any)
	if !ok {
		t.Fatalf("coveredSources = %#v, want an array", payload["coveredSources"])
	}
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		out = append(out, v.(string))
	}
	return out
}

func TestSendPatchInventoryDataInstalledCarriesCompletenessMarker(t *testing.T) {
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)

	pendingErr, installedErr := h.sendPatchInventoryData(
		nil,
		[]map[string]any{{"name": "KB1", "source": "microsoft"}},
		"", true, []string{"microsoft"}, []string{"microsoft"},
	)
	if pendingErr != nil || installedErr != nil {
		t.Fatalf("errors = %v, %v", pendingErr, installedErr)
	}
	payload, _ := rec.installedPayload(t)
	if payload == nil {
		t.Fatal("installed upload not sent")
	}
	if payload["full"] != true {
		t.Fatalf("full = %#v, want true", payload["full"])
	}
	if got := coveredOf(t, payload); !slices.Equal(got, []string{"microsoft"}) {
		t.Fatalf("coveredSources = %v, want [microsoft]", got)
	}
}

func TestSendPatchInventoryDataUploadsEmptyCompleteInstalledList(t *testing.T) {
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)

	if pendingErr, installedErr := h.sendPatchInventoryData(nil, nil, "", true, []string{"third_party"}, []string{"third_party"}); pendingErr != nil || installedErr != nil {
		t.Fatalf("errors = %v, %v", pendingErr, installedErr)
	}
	payload, raw := rec.installedPayload(t)
	if payload == nil {
		t.Fatal("an empty but complete installed listing must still be uploaded")
	}
	if !strings.Contains(raw, `"installed":[]`) {
		t.Fatalf("installed must serialize as an empty array, got %s", raw)
	}
	if payload["full"] != true {
		t.Fatalf("full = %#v, want true", payload["full"])
	}
}

func TestSendPatchInventoryDataInstalledWithoutCoverageHasNoMarker(t *testing.T) {
	for _, tc := range []struct {
		name     string
		source   string
		full     bool
		coverage []string
	}{
		{name: "no complete source", full: true, coverage: nil},
		{name: "empty coverage", full: true, coverage: []string{}},
		{name: "targeted upload", source: "microsoft", coverage: []string{"microsoft"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := &recordedRequests{}
			h := newInventoryHeartbeat(t, rec)
			if pendingErr, installedErr := h.sendPatchInventoryData(
				nil, []map[string]any{{"name": "KB1", "source": "microsoft"}}, tc.source, tc.full, nil, tc.coverage,
			); pendingErr != nil || installedErr != nil {
				t.Fatalf("errors = %v, %v", pendingErr, installedErr)
			}
			payload, _ := rec.installedPayload(t)
			if payload == nil {
				t.Fatal("installed upload not sent")
			}
			if _, ok := payload["full"]; ok {
				t.Fatalf("full = %#v, want omitted", payload["full"])
			}
			if _, ok := payload["coveredSources"]; ok {
				t.Fatalf("coveredSources = %#v, want omitted", payload["coveredSources"])
			}
		})
	}

	// And with nothing installed and no coverage, no installed upload is sent.
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)
	if pendingErr, installedErr := h.sendPatchInventoryData(nil, nil, "", true, []string{}, nil); pendingErr != nil || installedErr != nil {
		t.Fatalf("errors = %v, %v", pendingErr, installedErr)
	}
	if payload, _ := rec.installedPayload(t); payload != nil {
		t.Fatalf("installed upload sent without items or coverage: %#v", payload)
	}
}

func TestCollectPatchInventoryInstalledCoverage(t *testing.T) {
	h := &Heartbeat{}
	h.patchMgr = patching.NewPatchManager(
		&installedFakeProvider{id: "windows-update", complete: true, installed: []patching.InstalledPatch{{ID: "KB1", Title: "KB1"}}},
		// Same bucket (third_party): one failed listing leaves the bucket uncovered.
		&installedFakeProvider{id: "winget", complete: true},
		&installedFakeProvider{id: "chocolatey", complete: true, installedErr: errors.New("choco list timed out")},
		// Lists a recent window only, never a complete listing.
		&installedFakeProvider{id: "apple-softwareupdate", complete: false},
		// Installed reports never carry linux rows.
		&installedFakeProvider{id: "apt", complete: true},
	)

	_, installed, _, installedCovered, err := h.collectPatchInventory()
	if err == nil {
		t.Fatal("want the chocolatey listing error")
	}
	if len(installed) != 1 {
		t.Fatalf("installed = %d items, want 1", len(installed))
	}
	if !slices.Equal(installedCovered, []string{"microsoft"}) {
		t.Fatalf("installedCovered = %v, want [microsoft]", installedCovered)
	}

	h.patchMgr = patching.NewPatchManager(
		&installedFakeProvider{id: "windows-update", complete: true, installedErr: &patching.ScanDegradedError{Err: errors.New("3 unreadable")}},
	)
	_, _, _, installedCovered, _ = h.collectPatchInventory()
	if len(installedCovered) != 0 {
		t.Fatalf("installedCovered = %v after a degraded listing, want none", installedCovered)
	}
}

func TestSendPatchInventoryUploadsEmptyCompleteInstalledListing(t *testing.T) {
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)
	h.patchMgr = patching.NewPatchManager(&installedFakeProvider{id: "winget", complete: true})

	h.sendPatchInventory()

	payload, _ := rec.installedPayload(t)
	if payload == nil {
		t.Fatal("a successful scan with nothing installed must still upload the complete installed listing")
	}
	// The pending upload (with its own full sweep) still goes first.
	rec.mu.Lock()
	paths := make([]string, 0, len(rec.reqs))
	for _, req := range rec.reqs {
		paths = append(paths, req.path)
	}
	rec.mu.Unlock()
	if want := []string{"/api/v1/agents/agent-1/patches/pending", "/api/v1/agents/agent-1/patches/installed"}; !slices.Equal(paths, want) {
		t.Fatalf("requests = %v, want %v", paths, want)
	}
	if got := coveredOf(t, payload); !slices.Equal(got, []string{"third_party"}) {
		t.Fatalf("coveredSources = %v, want [third_party]", got)
	}
}

func TestSendPatchInventoryFailedInstalledScanClaimsNothing(t *testing.T) {
	rec := &recordedRequests{}
	h := newInventoryHeartbeat(t, rec)
	h.patchMgr = patching.NewPatchManager(&installedFakeProvider{
		id: "windows-update", complete: true, installedErr: errors.New("WUA search timed out"),
	})

	h.sendPatchInventory()

	if payload, _ := rec.installedPayload(t); payload != nil {
		t.Fatalf("a failed installed scan must not upload a completeness claim: %#v", payload)
	}
}
