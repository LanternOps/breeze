package sessionbroker

import (
	"testing"
	"time"
)

func TestSeedStopOnlyTargetsSeeds(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.startAsyncRun(t, "ordinary", true)
	rig.serveAcks(1, true)
	if _, err := rig.broker.ForwardBackupCommand("seed", "backup_run", []byte(`{"seed":{"stopPublishSeconds":900}}`), backupDeathWait, true); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1000, 0)
	for range 2 {
		until, ordinary := rig.broker.StopSeedRuns(now)
		if !ordinary || !until.Equal(time.Unix(1900, 0)) {
			t.Fatalf("until %v ordinary %v", until, ordinary)
		}
		now = now.Add(time.Second)
	}
	rig.replyStopped(t, rig.recvBackupStop(t, "seed"))
}

func TestSeedStopQueuedRun(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.forwardQueueAsync(t, rig.helper, "queued", ackQueued, []byte(`{"seed":{"stopPublishSeconds":901}}`))
	now := time.Unix(1000, 0)
	until, ordinary := rig.broker.StopSeedRuns(now)
	if ordinary || !until.Equal(now.Add(15*time.Minute)) {
		t.Fatalf("deadline %v ordinary %v", until, ordinary)
	}
	rig.recvBackupStop(t, "queued")
	rig.killHelper(t)
	if rig.trackedRuns() != 0 {
		t.Fatal("stopped seed kept for redispatch")
	}
}

func TestSeedStopSynchronous(t *testing.T) {
	rig := newBackupDeathRig(t)
	done := make(chan error, 1)
	go func() {
		_, err := rig.broker.ForwardBackupCommand("sync", "backup_run", []byte(`{"seed":{"stopPublishSeconds":900}}`), backupDeathWait, false)
		done <- err
	}()
	env, err := rig.helper.Recv()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1000, 0)
	until, ordinary := rig.broker.StopSeedRuns(now)
	if ordinary || !until.Equal(now.Add(15*time.Minute)) {
		t.Fatalf("deadline %v ordinary %v", until, ordinary)
	}
	rig.replyStopped(t, rig.recvBackupStop(t, "sync"))
	rig.replyStopped(t, env)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if rig.trackedRuns() != 0 {
		t.Fatal("synchronous seed still tracked")
	}
}
