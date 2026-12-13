package heartbeat

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/breeze-rmm/agent/internal/authstate"
	"github.com/breeze-rmm/agent/internal/config"
)

func TestIsDecommissionedRefusal(t *testing.T) {
	cases := map[string]bool{
		`{"error":"Device has been decommissioned","message":"Device has been decommissioned"}`:                             true,
		`{"error":"Device has been decommissioned"}`:                                                                        true,
		`{"error":"Device is quarantined pending admin approval","message":"Device is quarantined pending admin approval"}`: false,
		`{"error":"device_pending_assignment"}`:                                                                             false,
		`{"error":"device_uninstall_draining"}`:                                                                             false,
		`{"message":"Device has been decommissioned"}`:                                                                      false,
		`Device has been decommissioned`:                                                                                    false,
		``:                                                                                                                  false,
	}
	for body, want := range cases {
		if got := isDecommissionedRefusal([]byte(body)); got != want {
			t.Errorf("isDecommissionedRefusal(%q) = %v, want %v", body, got, want)
		}
	}
}

// #12714: once the uninstall drain is over, a removed device is refused with
// this 403 on every request. It now trips the shared auth monitor like a 401,
// so the agent backs off; other 403s still do not count.
func TestDoHeartbeatPost_DecommissionedRefusalBacksOff(t *testing.T) {
	cases := []struct {
		name     string
		body     string
		wantSkip bool
	}{
		{"decommissioned", `{"error":"Device has been decommissioned","message":"Device has been decommissioned"}`, true},
		{"quarantined", `{"error":"Device is quarantined pending admin approval","message":"Device is quarantined pending admin approval"}`, false},
		{"draining surface", `{"error":"device_uninstall_draining"}`, false},
		{"empty", ``, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			h := newRecoveryMarkerTestHeartbeat(&config.Config{AgentID: "agent-1", ServerURL: srv.URL, AuthToken: "t"})
			mon := authstate.NewMonitor(1)
			h.SetAuthMonitor(mon)

			if _, ok := h.doHeartbeatPost(srv.URL, &HeartbeatPayload{Status: "ok"}); ok {
				t.Fatal("doHeartbeatPost reported success on a 403")
			}
			if got := mon.ShouldSkip(); got != tc.wantSkip {
				t.Fatalf("ShouldSkip after a %s 403 = %v, want %v", tc.name, got, tc.wantSkip)
			}
		})
	}
}
