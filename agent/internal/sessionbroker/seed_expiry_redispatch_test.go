package sessionbroker

import (
	"strings"
	"testing"
	"time"
)

func TestSeedExpiryDuringRedispatchReportsOnce(t *testing.T) {
	rig := newBackupDeathRig(t)
	b := rig.broker
	rig.forwardQueueAsync(t, rig.helper, "seed", ackQueued, []byte(seedPayload))
	bh := b.backup
	bh.mu.Lock()
	run := bh.activeRuns["seed"]
	run.state = backupRunRedispatching
	bh.mu.Unlock()

	until, _ := b.StopSeedRunsForUpdate(time.Unix(100, 0))
	rig.replyStopped(t, rig.recvBackupStop(t, "seed"))
	if !b.StopBackupHelperIfIdleOrExpiredSeeds(until) {
		t.Fatal("expired seed blocked helper stop")
	}

	// Let session teardown finish before the outstanding redispatch fails.
	rig.killHelper(t)
	b.failRedispatch(bh, rig.session, run, "helper stopped during redispatch")
	if n := len(rig.forwarded); n != 1 {
		t.Fatalf("got %d terminal results for redispatching seed, want 1", n)
	}
	got := decodeBackupResult(t, <-rig.forwarded)
	if got.CommandID != "seed" || got.Success || !strings.Contains(got.Stderr, backupRunNeverStartedError) {
		t.Fatalf("unexpected redispatch result: %+v", got)
	}
}
