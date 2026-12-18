package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

func TestSeedHandoffDefersUpgradeForOneBeat(t *testing.T) {
	const version = "0.118.0"
	h := &Heartbeat{
		seedStop: func(time.Time) (time.Time, bool) { return time.Time{}, false },
	}
	broker := newFakeBackupForwarder()
	h.backupForwarderOverride = seedHandoffBroker{broker, func() {
		// The offer arrives after forwarding starts, before the broker records the seed.
		h.observeSeedOffer(version)
		if h.beginUpgrade(version) {
			t.Fatal("upgrade started during seed handoff")
		}
	}}

	cmd := Command{Type: tools.CmdBackupRun, Payload: map[string]any{"seed": map[string]any{}}}
	if got := forwardToBackupHelper(h, cmd, time.Minute); got.Status != "completed" {
		t.Fatalf("seed forwarding failed: %+v", got)
	}
	if !h.beginUpgrade(version) {
		t.Fatal("upgrade still deferred on the next beat after seed completion")
	}
}
