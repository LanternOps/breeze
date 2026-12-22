package sessionbroker

import (
	"encoding/json"
	"os"
	"os/exec"

	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

func TestRestoreWaitFollowsProgressAndStopsOnlyIdleCommand(t *testing.T) {
	broker, s, helper, progress := newVerifyTestBroker(t)
	const idle = 300 * time.Millisecond
	result := make(chan *ipc.Envelope, 1)
	go func() {
		env, err := broker.ForwardBackupCommand("restore", "backup_restore", nil, idle, false)
		if err != nil {
			t.Errorf("forward: %v", err)
		}
		result <- env
	}()
	if _, err := helper.Recv(); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 5; i++ {
		select {
		case <-result:
			t.Fatal("gave up during download")
		case <-time.After(idle / 3):
		}
		if err := helper.SendTyped("", backupipc.TypeBackupProgress, map[string]any{"commandId": "restore", "phase": "downloading", "current": i, "filesRestored": 3, "bytesRestored": 90}); err != nil {
			t.Fatal(err)
		}
		<-progress
	}
	// Both unrelated and identical frames arrive late enough that accepting
	// either would push the deadline past the assertion below.
	time.Sleep(2 * idle / 3)
	for _, id := range []string{"other", "restore"} {
		current := 5
		if id == "other" {
			current = 99
		} // Would advance the restore if routed to the wrong waiter.
		if err := helper.SendTyped("", backupipc.TypeBackupProgress, map[string]any{"commandId": id, "phase": "downloading", "current": current, "filesRestored": 3, "bytesRestored": 90}); err != nil {
			t.Fatal(err)
		}
		<-progress
	}
	select {
	case env := <-result:
		if env == nil {
			t.Fatal("missing failure result")
		}
		var r backupipc.BackupCommandResult
		var counts struct {
			FilesRestored int
			BytesRestored int64
		}
		if json.Unmarshal(env.Payload, &r) != nil || r.Success || r.Stderr == "" || json.Unmarshal([]byte(r.Stdout), &counts) != nil || counts.FilesRestored != 3 || counts.BytesRestored != 90 {
			t.Fatalf("wrong idle result %+v", r)
		}
	case <-time.After(2 * idle / 3):
		t.Fatal("idle restore not stopped")
	}
	if p, ok := pendingEntry(s, "restore"); !ok || !p.discard {
		t.Fatal("missing late reply marker")
	}
	if err := helper.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	stop, err := helper.Recv()
	if err != nil {
		t.Fatal(err)
	}
	var req backupipc.BackupCommandRequest
	var target struct{ JobID string }
	if json.Unmarshal(stop.Payload, &req) != nil || req.CommandType != "backup_stop" || json.Unmarshal(req.Payload, &target) != nil || target.JobID != "restore" {
		t.Fatalf("wrong stop %+v", req)
	}
	if err := helper.SendTyped(stop.ID, backupipc.TypeBackupResult, backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"stopped":true,"drained":true}`}); err != nil {
		t.Fatal(err)
	}
}

func TestRestoreWaitCeiling(t *testing.T) {
	// Capture this session's log without replacing the package logger
	// while other sessions are winding down.
	if os.Getenv("BREEZE_CEILING_CHILD") == "" {
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestRestoreWaitCeiling$")
		cmd.Env = append(os.Environ(), "BREEZE_CEILING_CHILD=1")
		out, err := cmd.CombinedOutput()
		if err != nil || !strings.Contains(string(out), "restore duration limit") || strings.Contains(string(out), "idle") {
			t.Fatalf("ceiling log: %v %s", err, out)
		}
		return
	}
	synctest.Test(t, func(t *testing.T) {
		broker, _, helper, progress := newVerifyTestBroker(t)
		defer func() { _ = helper.Close() }()
		result := make(chan *ipc.Envelope, 1)
		go func() {
			env, _ := broker.ForwardBackupCommand("restore", "backup_restore", nil, 48*time.Hour, false)
			result <- env
		}()
		if _, err := helper.Recv(); err != nil {
			t.Fatal(err)
		}
		for day := 1; day <= 6; day++ {
			time.Sleep(24 * time.Hour)
			if err := helper.SendTyped("", backupipc.TypeBackupProgress, map[string]any{"commandId": "restore", "phase": "installing", "bytesProcessed": day, "filesRestored": 3, "bytesRestored": 90}); err != nil {
				t.Fatal(err)
			}
			<-progress
		}
		select {
		case env := <-result:
			var r backupipc.BackupCommandResult
			if env == nil || json.Unmarshal(env.Payload, &r) != nil || r.Success || !strings.Contains(r.Stderr, "7 days") || !strings.Contains(r.Stdout, `"filesRestored":3`) || !strings.Contains(r.Stdout, `"bytesRestored":90`) {
				t.Fatalf("ceiling: %+v", r)
			}
			stop, err := helper.Recv()
			if err != nil {
				t.Fatal(err)
			}
			if err := helper.SendTyped(stop.ID, backupipc.TypeBackupResult, backupipc.BackupCommandResult{CommandID: stop.ID, Success: true, Stdout: `{"stopped":true,"drained":true}`}); err != nil {
				t.Fatal(err)
			}
		case <-time.After(25 * time.Hour):
			t.Fatal("progress extended restore beyond seven days")
		}
	})
}

func TestRestorePhaseOncePerFile(t *testing.T) {
	w := new(restoreWait)
	for _, phase := range []string{"checking", "installing"} {
		w.observe(backupipc.BackupProgress{Phase: phase, Current: 1})
	}
	w.last = time.Time{}
	w.observe(backupipc.BackupProgress{Phase: "checking", Current: 1})
	if !w.last.IsZero() {
		t.Error("repeated phase advanced")
	}
	w.observe(backupipc.BackupProgress{Phase: "checking", Current: 2})
	if w.last.IsZero() {
		t.Error("missed next file")
	}
}
