package heartbeat

import (
	"errors"
	"net/http"
	"testing"

	"github.com/breeze-rmm/agent/internal/security"
)

func TestSendDefenderDetectionsOnlyWhenTheListChanged(t *testing.T) {
	rs := newRouteServer(t)
	h, _ := deferralTestHeartbeat(t, rs)
	path := "/api/v1/agents/" + h.config.AgentID + "/security/detections"

	var list []security.DefenderDetection
	var readErr error
	prev := getDefenderDetections
	getDefenderDetections = func() ([]security.DefenderDetection, error) { return list, readErr }
	t.Cleanup(func() { getDefenderDetections = prev })

	step := func(name string, want int) {
		t.Helper()
		h.sendDefenderDetections()
		if got := rs.count(path); got != want {
			t.Fatalf("%s: %d uploads, want %d", name, got, want)
		}
	}

	step("empty list", 0)
	readErr = security.ErrNotSupported
	step("no Defender", 0)
	readErr = errors.New("read failed")
	step("read error", 0)
	readErr = nil

	list = []security.DefenderDetection{{DetectionID: "{A}", StatusID: 1}}
	rs.answer(path, func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadRequest) })
	step("refused", 1)
	rs.answer(path, nil)
	step("sent again after a refusal", 2)
	step("unchanged", 2)
	list = []security.DefenderDetection{{DetectionID: "{A}", StatusID: 3}}
	step("status changed", 3)
	step("unchanged again", 3)
}
