package main

import (
	"context"
	"encoding/json"
	"net"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

func TestRestoreFailureCounts(t *testing.T) {
	r := marshalRestoreResult(&backup.RestoreResult{FilesRestored: 2, BytesRestored: 48}, context.Canceled)
	var body backup.RestoreResult
	if r.Success || json.Unmarshal([]byte(r.Stdout), &body) != nil || body.FilesRestored != 2 || body.BytesRestored != 48 {
		t.Fatalf("cancelled restore: %+v", r)
	}
}

func TestRestoreTimeoutCancelsHelper(t *testing.T) {
	a, b := net.Pipe()
	defer func() { _ = a.Close() }()
	defer func() { _ = b.Close() }()
	s := sessionbroker.NewSession(ipc.NewConn(a), 0, "", "", "", "restore", nil)
	broker := new(sessionbroker.Broker)
	broker.SetBackupSession(s)
	go s.RecvLoop(func(_ *sessionbroker.Session, _ *ipc.Envelope) {})
	helper := ipc.NewConn(b)
	canceller := newActiveCommandCanceller()
	result := make(chan *ipc.Envelope, 1)
	go func() {
		env, _ := broker.ForwardBackupCommand("restore", "backup_restore", nil, 250*time.Millisecond, false)
		result <- env
	}()
	if err := helper.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	env, err := helper.Recv()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cleanup := canceller.track(env.ID)
	for range 4 {
		if err := helper.SendTyped("", backupipc.TypeBackupProgress, map[string]any{"commandId": env.ID, "phase": "checking", "current": 100, "filesRestored": 2, "bytesRestored": 48}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(80 * time.Millisecond)
	}
	select {
	case reply := <-result:
		var r backupipc.BackupCommandResult
		var counts backup.RestoreResult
		if reply == nil || json.Unmarshal(reply.Payload, &r) != nil || r.Success || json.Unmarshal([]byte(r.Stdout), &counts) != nil || counts.FilesRestored != 2 || counts.BytesRestored != 48 {
			t.Fatalf("result: %+v", r)
		}
	case <-time.After(80 * time.Millisecond):
		t.Fatal("duplicate frames postponed stop")
	}
	stop, err := helper.Recv()
	if err != nil {
		t.Fatal(err)
	}
	drained := make(chan struct{})
	go func() { handleBackupCommand(helper, stop, nil, nil, canceller); close(drained) }()
	select {
	case <-ctx.Done():
		cleanup()
	case <-time.After(time.Second):
		t.Fatal("restore still active")
	}
	select {
	case <-drained:
	case <-time.After(time.Second):
		t.Fatal("stop did not drain")
	}
}

func TestLateRestoreCallback(t *testing.T) {
	cfg := backup.RestoreConfig{}
	stop := startRestoreProgress(&cfg, nil, "restore")
	stop()
	cfg.OnProgress("checking", 1, 1, "", 1, 1, 1)
}

func TestHelperVerifyRoot(t *testing.T) {
	old := agentHelper
	defer func() { agentHelper = old }()
	if verifyOptions(new(ipc.Conn), "id", "verifying", 0).WorkRoot != "" {
		t.Error("standalone uses state")
	}
	agentHelper = true
	for _, phase := range []string{"verifying", "test_restore"} {
		if verifyOptions(nil, "id", phase, 0).WorkRoot != backupRestoreWorkRoot() {
			t.Error(phase)
		}
	}
}

func TestMillionRestoreDetails(t *testing.T) {
	const total = 1000000
	paths := make([]string, 1024)
	for i := range paths {
		paths[i] = "file"
	}
	warnings := append([]string{"junctions", "ownership", "security"}, paths...)
	omitted := total - len(paths)
	body := &backup.RestoreResult{
		Status: "failed", FilesFailed: total, FailedFiles: paths, FailedFilesOmitted: omitted,
		Warnings: warnings, WarningsOmitted: omitted,
		SecurityDescriptorQuarantined: total, SecurityDescriptorQuarantinedPaths: paths,
		SecurityDescriptorQuarantinedPathsOmitted: omitted,
	}
	out, _, _ := fitBackupResultForCommand("backup_restore", marshalRestoreResult(body, nil))
	var result backup.RestoreResult
	if err := json.Unmarshal([]byte(out.Stdout), &result); err != nil {
		t.Fatal(err)
	}
	if result.FilesFailed != total || result.FailedFilesOmitted != 999000 || result.WarningsOmitted != total-96 || result.SecurityDescriptorQuarantinedPathsOmitted != 999900 {
		t.Fatalf("omitted %d failures, %d warnings, %d restricted paths", result.FailedFilesOmitted, result.WarningsOmitted, result.SecurityDescriptorQuarantinedPathsOmitted)
	}
	if len(result.Warnings) < 3 || result.Warnings[0] != "junctions" || result.Warnings[1] != "ownership" || result.Warnings[2] != "security" {
		t.Fatal("missing summaries")
	}
}
