package heartbeat

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/patching"
)

// aptDegradedStub is an apt provider whose index refresh failed (#13263).
type aptDegradedStub struct {
	heartbeatMockProvider
	pending []patching.AvailablePatch
}

func (aptDegradedStub) ID() string { return "apt" }
func (s aptDegradedStub) Scan() ([]patching.AvailablePatch, error) {
	return s.pending, &patching.ScanDegradedError{Err: errors.New("apt-get update failed, package index may be stale: E: Could not resolve")}
}
func (aptDegradedStub) GetInstalled() ([]patching.InstalledPatch, error) {
	return []patching.InstalledPatch{{ID: "openssl", Title: "openssl", Version: "3.0.2"}}, nil
}

// A manual "scan now" on a host whose apt index could not be refreshed must
// not complete as a clean scan: with zero pending updates that reads as "up
// to date" in the UI. What was found is still uploaded, then the command fails
// with the reason.
func TestPatchScanDegradedAptFailsCommandAfterUpload(t *testing.T) {
	for _, tc := range []struct {
		name    string
		pending []patching.AvailablePatch
	}{
		{"no pending updates", nil},
		{"some pending updates", []patching.AvailablePatch{{ID: "curl", Title: "curl", Version: "7.81"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var uploads atomic.Int32
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.ReadAll(r.Body)
				uploads.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			defer ts.Close()

			h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", ServerURL: ts.URL, AuthToken: "token"}, "0.1.0", nil, nil)
			h.retryCfg = httputil.RetryConfig{MaxRetries: 0}
			h.patchMgr = patching.NewPatchManager(&aptDegradedStub{pending: tc.pending})

			res := handlePatchScan(h, Command{ID: "cmd-1", Type: "patch_scan", Payload: map[string]any{}})
			if res.Status != "failed" {
				t.Fatalf("status = %q, want failed (stdout %s)", res.Status, res.Stdout)
			}
			if !strings.Contains(res.Error, "package index may be stale") {
				t.Fatalf("error = %q, want the refresh reason", res.Error)
			}
			if uploads.Load() == 0 {
				t.Fatal("nothing was uploaded; the found items must still reach the server")
			}
		})
	}
}
