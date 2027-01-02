package main

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
)

func TestOrdinaryPauseDrainsUntilTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newActiveCommandCanceller()
		ctx, done := c.track("job")
		defer done()
		start := time.Now()
		result := executeCommand(backupipc.BackupCommandRequest{CommandType: "backup_stop", Payload: []byte(`{"jobId":"job","reason":"cancelled"}`)}, nil, nil, nil, c)
		if elapsed := time.Since(start); !result.Success || result.Stdout != `{"stopped":true,"drained":false}` || elapsed != backupStopDrainTimeout || ctx.Err() == nil {
			t.Fatalf("ordinary pause after %s: %+v, context err=%v", elapsed, result, ctx.Err())
		}
	})
}

func seedRunRequest(id string) backupipc.BackupCommandRequest {
	return backupipc.BackupCommandRequest{
		CommandID: id, CommandType: backupipc.CommandBackupRun,
		Payload: []byte(`{"seed":{"stopPublishSeconds":900}}`),
	}
}

func TestSeedStopIPC(t *testing.T) {
	for _, tc := range []struct{ name, payload, want string }{
		{"pause", `{"jobId":"job","reason":"cancelled"}`, `{"stopped":true,"drained":false}`},
		{"update", `{"jobId":"job","reason":"update"}`, `{"stopped":true,"drained":false}`},
		{"reboot", `{"reason":"reboot"}`, `{"stopped":true}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				c := newActiveCommandCanceller()
				ctx, done := c.track("job")
				defer done()
				other, finish := c.track("other")
				defer finish()
				called := 0
				run := &activeCommandCanceller{commandTracking: c.commandTracking}
				unregister := run.registerSeedStop(seedRunRequest("job"), func() { called++ })
				defer unregister()
				start := time.Now()
				for range 2 {
					result := executeCommand(backupipc.BackupCommandRequest{CommandType: "backup_stop", Payload: []byte(tc.payload)}, nil, nil, nil, c)
					if elapsed := time.Since(start); !result.Success || result.Stdout != tc.want || elapsed != 0 || ctx.Err() != nil || called != 1 {
						t.Fatalf("seed stop after %s: %+v, context err=%v, requests=%d", elapsed, result, ctx.Err(), called)
					}
				}
				if (other.Err() != nil) != (tc.name == "reboot") {
					t.Errorf("unrelated run: %v", other.Err())
				}
				if !c.cancelAll() || ctx.Err() == nil {
					t.Error("connection shutdown must still cancel the seed")
				}
			})
		})
	}
}

func TestAutoSliceStopDrainsAsOrdinary(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newActiveCommandCanceller()
		req := seedRunRequest("job")
		req.Payload = []byte(`{"seed":{"autoSlice":true,"stopPublishSeconds":900}}`)
		ctx, done := c.track(req.CommandID)
		defer done()
		unregister := c.registerSeedStop(req, func() { t.Error("unexpected checkpoint request") })
		defer unregister()
		start := time.Now()
		result := executeCommand(backupipc.BackupCommandRequest{CommandType: "backup_stop", Payload: []byte(`{"jobId":"job","reason":"update"}`)}, nil, nil, nil, c)
		if elapsed := time.Since(start); !result.Success || result.Stdout != `{"stopped":true,"drained":false}` || elapsed != backupStopDrainTimeout || ctx.Err() == nil {
			t.Fatalf("auto stop after %s: %+v, context err=%v", elapsed, result, ctx.Err())
		}
	})
}
