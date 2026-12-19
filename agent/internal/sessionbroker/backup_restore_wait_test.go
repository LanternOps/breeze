package sessionbroker

import (
	"encoding/json"
	"testing"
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
	if err := helper.SendTyped("", backupipc.TypeBackupProgress, map[string]any{"commandId": "other", "phase": "restoring", "filesRestored": 4, "bytesRestored": 120}); err != nil {
		t.Fatal(err)
	}
	<-progress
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
	case <-time.After(2 * time.Second):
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
