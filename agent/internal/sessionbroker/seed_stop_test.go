package sessionbroker

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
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

const seedPayload = `{"seed":{"stopPublishSeconds":60}}`

func TestSeedStoppedDuringRedispatch(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.forwardQueueAsync(t, rig.helper, "queued", ackQueued, []byte(seedPayload))
	bh := rig.broker.backup
	bh.mu.Lock()
	run := bh.activeRuns["queued"]
	run.state = backupRunRedispatching
	bh.mu.Unlock()
	rig.broker.StopSeedRunsForUpdate(time.Unix(100, 0))
	rig.replyStopped(t, rig.recvBackupStop(t, "queued"))
	fresh := attachReplacementHelper(t, rig.broker, "new")
	ackNext(fresh.helper, ackStarted)
	_, err := rig.broker.forwardTrackedBackupRun(bh, fresh.session, run.req, backupDeathWait, 1)
	if err == nil || !strings.Contains(err.Error(), backupRunNeverStartedError) || rig.trackedRuns() != 0 {
		t.Fatalf("stopped seed redispatched, err=%v", err)
	}
}

func TestSeedUpdateStopKeepsHelperWording(t *testing.T) {
	rig := newBackupDeathRig(t)
	rig.forwardQueueAsync(t, rig.helper, "seed", ackStarted, []byte(seedPayload))
	rig.broker.StopSeedRunsForUpdate(time.Unix(100, 0))
	rig.replyStopped(t, rig.recvBackupStop(t, "seed"))
	rig.sendTerminal(t, "seed", "backup stopped")
	if got := decodeBackupResult(t, rig.nextForwarded(t)).Stderr; got != "backup stopped" {
		t.Fatalf("update stop was rewritten to %q", got)
	}
}

func TestSeedExpirySwap(t *testing.T) {
	for _, ordinary := range []bool{false, true} {
		t.Run(fmt.Sprintf("ordinaryBefore=%v", ordinary), func(t *testing.T) {
			rig := newBackupDeathRig(t)
			b := rig.broker
			rig.forwardQueueAsync(t, rig.helper, "seed", ackStarted, []byte(seedPayload))
			until, _ := b.StopSeedRunsForUpdate(time.Unix(100, 0))
			rig.replyStopped(t, rig.recvBackupStop(t, "seed"))
			if !b.HasSeedRuns() || b.StopBackupHelperIfIdleOrExpiredSeeds(until.Add(-1)) {
				t.Fatal("stopped before expiry")
			}
			if ordinary {
				rig.startAsyncRun(t, "ordinary", true)
			}
			if b.StopBackupHelperIfIdleOrExpiredSeeds(until) == ordinary {
				t.Fatalf("wrong swap decision, ordinary=%v", ordinary)
			}
			if ordinary {
				rig.startAsyncRun(t, "still-connected", true)
				return
			}
			if b.HasSeedRuns() || b.backup.session != nil {
				t.Fatal("expired helper still available")
			}
			fresh := attachReplacementHelper(t, b, "new")
			rig.forwardQueueAsync(t, fresh.helper, "ordinary", ackStarted, nil)
			rig.session.backupHelperStopSignalled.Store(true)
			rig.killHelper(t)
			got := decodeBackupResult(t, rig.nextForwarded(t))
			if got.CommandID != "seed" || got.Success || !strings.Contains(got.Stderr, "update") || strings.Contains(got.Stderr, "restart") || rig.trackedRuns() != 1 {
				t.Fatalf("wrong terminal result after %v: %+v", until, got)
			}
			rig.expectNoForwarded(t)
		})
	}
}

func TestSeedExpiryPendingAck(t *testing.T) {
	rig := newBackupDeathRig(t)
	done := make(chan error, 1)
	go func() {
		_, err := rig.broker.ForwardBackupCommand("pending", "backup_run", []byte(seedPayload), backupDeathWait, true)
		done <- err
	}()
	env, err := rig.helper.Recv()
	if err != nil {
		t.Fatal(err)
	}
	until, _ := rig.broker.StopSeedRunsForUpdate(time.Unix(100, 0))
	rig.replyStopped(t, rig.recvBackupStop(t, "pending"))
	if !rig.broker.StopBackupHelperIfIdleOrExpiredSeeds(until) {
		t.Fatal("pending seed did not expire")
	}
	if rig.trackedRuns() != 0 {
		t.Error("pending expired seed still owns the next helper")
	}
	if err := rig.helper.SendTyped(env.ID, backupipc.TypeBackupResult, backupipc.BackupCommandResult{CommandID: "pending", Success: true, Stdout: ackStarted}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal("buffered ack failed before session ended", err)
	}
	rig.sendTerminal(t, "pending", "backup stopped")
	rig.killHelper(t)
	if got := decodeBackupResult(t, rig.nextForwarded(t)); got.Stderr != "backup stopped" {
		t.Fatalf("lost final reply: %+v", got)
	}
	rig.expectNoForwarded(t)
}

func TestAutoSliceMaintenanceKeepsHelperBusy(t *testing.T) {
	for _, ack := range []string{ackQueued, ackStarted} {
		t.Run(ack, func(t *testing.T) {
			rig := newBackupDeathRig(t)
			payload := []byte(`{"seed":{"autoSlice":true,"seriesId":null,"ordinal":1,"sliceKind":"reconcile","stopPublishSeconds":900}}`)
			rig.forwardQueueAsync(t, rig.helper, "auto", ack, payload)
			b := rig.broker
			if b.HasSeedRuns() {
				t.Fatal("ordinary backup counted as an active seed")
			}
			now := time.Unix(1000, 0)
			for _, stop := range []func(time.Time) (time.Time, bool){b.StopSeedRunsForUpdate, b.StopSeedRuns} {
				if until, ordinary := stop(now); !ordinary || !until.IsZero() {
					t.Fatalf("ordinary backup got publication deadline %v, ordinary %v", until, ordinary)
				}
			}
			if b.StopBackupHelperIfIdleOrExpiredSeeds(now.Add(time.Hour)) || rig.trackedRuns() != 1 {
				t.Fatal("ordinary backup lost helper after seed grace")
			}
			if b.StopBackupRunsForRestart() != 1 {
				t.Fatal("ordinary restart did not stop the backup")
			}
			rig.replyStopped(t, rig.recvBackupStop(t, "auto"))
		})
	}
}
