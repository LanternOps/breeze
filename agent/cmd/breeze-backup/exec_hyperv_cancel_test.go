package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

func TestActiveCommandCanceller_AliasCancelsAndJoins(t *testing.T) {
	c := newActiveCommandCanceller()
	ctx, cleanup := c.track("cmd-1")
	release := c.alias("job-1", "cmd-1")

	if !c.cancel("job-1") {
		t.Fatal("cancel by alias reported the run as not tracked")
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("cancelling the alias did not cancel the tracked command's context")
	}
	if c.waitDone("job-1", 20*time.Millisecond) {
		t.Fatal("waitDone by alias returned before the command unwound")
	}
	go func() {
		time.Sleep(10 * time.Millisecond)
		cleanup()
		release()
	}()
	if !c.waitDone("job-1", time.Second) {
		t.Fatal("waitDone by alias did not observe the command's cleanup")
	}

	// No-ops: an empty alias, an alias equal to its command id, and an alias
	// of an id that is not tracked.
	_, cleanup2 := c.track("cmd-2")
	defer cleanup2()
	c.alias("", "cmd-2")()
	c.alias("cmd-2", "cmd-2")()
	c.alias("job-3", "cmd-untracked")()
	if c.cancel("job-3") {
		t.Fatal("an alias of an untracked command must not be registered")
	}
	if c.cancel("") {
		t.Fatal("an empty alias must not be registered")
	}
	// The no-op release of an alias equal to the command id must not drop the
	// command itself.
	if !c.cancel("cmd-2") {
		t.Fatal("releasing a no-op alias removed the tracked command")
	}

	// An alias already tracked (a real command id) is never replaced.
	ctx4, cleanup4 := c.track("cmd-4")
	defer cleanup4()
	ctx5, cleanup5 := c.track("cmd-5")
	defer cleanup5()
	c.alias("cmd-5", "cmd-4")()
	c.cancel("cmd-5")
	select {
	case <-ctx5.Done():
	default:
		t.Fatal("cmd-5 must still cancel its own run")
	}
	select {
	case <-ctx4.Done():
		t.Fatal("an alias that collides with a tracked command id redirected its cancel")
	default:
	}
}

func TestActiveCommandCanceller_AliasReleaseRemovesOnlyTheAlias(t *testing.T) {
	c := newActiveCommandCanceller()
	ctx, cleanup := c.track("cmd-1")
	defer cleanup()
	release := c.alias("job-1", "cmd-1")
	release()
	release() // idempotent

	if c.cancel("job-1") {
		t.Fatal("a released alias still cancels")
	}
	select {
	case <-ctx.Done():
		t.Fatal("releasing the alias cancelled the command")
	default:
	}
	if !c.cancel("cmd-1") {
		t.Fatal("releasing the alias removed the command")
	}
}

func TestHypervJobAliases(t *testing.T) {
	got := hypervJobAliases(json.RawMessage(`{"jobId":"j","backupJobId":"b","restoreJobId":"r"}`))
	sort.Strings(got)
	if strings.Join(got, ",") != "b,j,r" {
		t.Fatalf("aliases = %q, want b, j, r", got)
	}
	if got := hypervJobAliases(json.RawMessage(`{"jobId":"","backupJobId":"b","restoreJobId":""}`)); len(got) != 1 || got[0] != "b" {
		t.Fatalf("aliases = %q, want only b", got)
	}
	if got := hypervJobAliases(json.RawMessage(`not json`)); got != nil {
		t.Fatalf("aliases of invalid JSON = %q, want nil", got)
	}
}

// startExecuteCommand runs executeCommand in the background and returns its
// result channel.
func startExecuteCommand(req backupipc.BackupCommandRequest, mgr *backup.BackupManager, c *activeCommandCanceller) <-chan backupipc.BackupCommandResult {
	out := make(chan backupipc.BackupCommandResult, 1)
	go func() { out <- executeCommand(req, mgr, nil, nil, c) }()
	return out
}

func awaitResult(t *testing.T, ch <-chan backupipc.BackupCommandResult, limit time.Duration) backupipc.BackupCommandResult {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-time.After(limit):
		t.Fatalf("the command did not return within %s", limit)
		return backupipc.BackupCommandResult{}
	}
}

// An on-demand Hyper-V backup arrives under a fresh command id with the job
// id in its payload; backup_stop names the job id.
func TestExecuteCommand_BackupStopByJobIDStopsHypervBackup(t *testing.T) {
	stagingBase := t.TempDir()
	prevStaging := helperStagingDir
	helperStagingDir = stagingBase
	t.Cleanup(func() { helperStagingDir = prevStaging })
	fastHypervGuard(t)
	started := make(chan struct{})
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, blockingExport(started))

	payload, err := json.Marshal(map[string]any{
		"jobId":          "job-9",
		"vmName":         "Accounting VM",
		"provider":       "local",
		"providerConfig": map[string]any{"path": privateStoreTempDir(t)},
	})
	if err != nil {
		t.Fatal(err)
	}
	c := newActiveCommandCanceller()
	backupDone := startExecuteCommand(backupipc.BackupCommandRequest{CommandID: "cmd-9", CommandType: "hyperv_backup", Payload: payload}, nil, c)
	select {
	case <-started:
	case r := <-backupDone:
		t.Fatalf("the backup returned before its export started: %+v", r)
	case <-time.After(5 * time.Second):
		t.Fatal("the export never started")
	}

	stop := executeCommand(backupipc.BackupCommandRequest{CommandID: "stop-1", CommandType: "backup_stop", Payload: json.RawMessage(`{"jobId":"job-9"}`)}, nil, nil, nil, c)

	if !stop.Success || stop.Stdout != `{"stopped":true,"drained":true}` {
		t.Fatalf("backup_stop = %+v, want stopped and drained", stop)
	}
	r := awaitResult(t, backupDone, 5*time.Second)
	if r.Success || !strings.HasPrefix(r.Stderr, "backup stopped:") {
		t.Fatalf("backup result = success %v, %q; want a 'backup stopped:' failure", r.Success, r.Stderr)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

func TestExecuteCommand_BackupStopByJobIDStopsHypervRestore(t *testing.T) {
	mgr, provider, stagingBase := newBlockingRestoreManager(t, "hv-stop-restore")
	importDir := t.TempDir()
	fastHypervGuard(t)
	rec := stubHypervSeams(t, nil, constFree(100*gib), func() (string, error) { return importDir, nil }, nil)

	payload, err := json.Marshal(map[string]any{
		"snapshotId":   "hv-stop-restore",
		"vmName":       "Recovered VM",
		"restoreJobId": "restore-7",
	})
	if err != nil {
		t.Fatal(err)
	}
	c := newActiveCommandCanceller()
	restoreDone := startExecuteCommand(backupipc.BackupCommandRequest{CommandID: "cmd-7", CommandType: "hyperv_restore", Payload: payload}, mgr, c)
	select {
	case <-provider.started:
	case r := <-restoreDone:
		t.Fatalf("the restore returned before its download started: %+v", r)
	case <-time.After(5 * time.Second):
		t.Fatal("the download never started")
	}

	stop := executeCommand(backupipc.BackupCommandRequest{CommandID: "stop-2", CommandType: "backup_stop", Payload: json.RawMessage(`{"jobId":"restore-7"}`)}, nil, nil, nil, c)

	if !stop.Success || stop.Stdout != `{"stopped":true,"drained":true}` {
		t.Fatalf("backup_stop = %+v, want stopped and drained", stop)
	}
	r := awaitResult(t, restoreDone, 5*time.Second)
	if r.Success || !strings.HasPrefix(r.Stderr, "backup stopped:") {
		t.Fatalf("restore result = success %v, %q; want a 'backup stopped:' failure", r.Success, r.Stderr)
	}
	if rec.importCalls != 0 {
		t.Fatalf("Import-VM ran %d time(s) after the restore was stopped", rec.importCalls)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// runTrackedHyperv keeps a context the queue already tracks for the command
// (re-entrant track) and still adds the job-id aliases.
func TestRunTrackedHyperv_ReusesTheQueueContextAndAliases(t *testing.T) {
	c := newActiveCommandCanceller()
	queueCtx, cleanup := c.track("cmd-1")
	defer cleanup()
	req := backupipc.BackupCommandRequest{CommandID: "cmd-1", Payload: json.RawMessage(`{"jobId":"job-1"}`)}

	runTrackedHyperv(req, c, func(ctx context.Context) backupipc.BackupCommandResult {
		if ctx != queueCtx {
			t.Error("the run did not get the queue's tracked context")
		}
		if !c.cancel("job-1") {
			t.Error("the job id alias was not registered while the run was live")
		}
		return ok("{}")
	})

	if c.cancel("job-1") {
		t.Fatal("the alias outlived the run")
	}
}

// #13126 finding 4: an on-demand Hyper-V backup queued behind another
// workload must be stoppable by its job id while it waits, and the stop must
// keep it from ever starting.
func TestQueuedHypervBackup_StopByJobIDBeforeItStarts(t *testing.T) {
	stagingBase := t.TempDir()
	prevStaging := helperStagingDir
	helperStagingDir = stagingBase
	t.Cleanup(func() { helperStagingDir = prevStaging })
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, fakeExport(false))

	payload, err := json.Marshal(map[string]any{
		"jobId":          "job-queued",
		"vmName":         "Accounting VM",
		"provider":       "local",
		"providerConfig": map[string]any{"path": privateStoreTempDir(t)},
	})
	if err != nil {
		t.Fatal(err)
	}
	req := backupipc.BackupCommandRequest{CommandID: "cmd-queued", CommandType: "hyperv_backup", Async: true, QueueAsync: true, Payload: payload}
	envPayload, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}

	queue := newBackupExecutionQueue()
	c := newActiveCommandCanceller()
	active := admitBackupWorkload(queue, c, backupipc.BackupCommandRequest{CommandID: "active", CommandType: "backup_run"})
	ticket := admitBackupWorkload(queue, c, req)

	agentSide, helperSide := net.Pipe()
	t.Cleanup(func() { _ = agentSide.Close(); _ = helperSide.Close() })
	envelopes := startEnvelopeReader(ipc.NewConn(agentSide))
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleBackupCommand(ipc.NewConn(helperSide), &ipc.Envelope{ID: "cmd-queued", Payload: envPayload}, nil, nil, c, ticket)
	}()
	ack := nextBackupResult(t, envelopes)
	if ack.ID != "cmd-queued" {
		t.Fatalf("first result %q is not the admission ack", ack.ID)
	}

	stopDone := make(chan backupipc.BackupCommandResult, 1)
	go func() {
		stopDone <- executeCommand(backupipc.BackupCommandRequest{CommandID: "stop-q", CommandType: "backup_stop", Payload: json.RawMessage(`{"jobId":"job-queued"}`)}, nil, nil, nil, c)
	}()
	var stop backupipc.BackupCommandResult
	select {
	case stop = <-stopDone:
	case <-time.After(5 * time.Second):
		t.Fatal("backup_stop did not return")
	}
	// The workload ahead finishes only now: a queued run that ignored the
	// stop would start here.
	active.release()

	final := nextBackupResult(t, envelopes)
	<-done
	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(final.Payload, &result); err != nil {
		t.Fatal(err)
	}
	if !stop.Success || stop.Stdout != `{"stopped":true,"drained":true}` {
		t.Errorf("backup_stop = %+v, want stopped and drained", stop)
	}
	if result.Success || !strings.HasPrefix(result.Stderr, "backup stopped:") {
		t.Errorf("queued backup result = success %v, %q; want a 'backup stopped:' failure", result.Success, result.Stderr)
	}
	if rec.exportCalls != 0 {
		t.Errorf("Export-VM ran %d time(s) for a backup stopped while queued", rec.exportCalls)
	}
	if c.cancel("job-queued") {
		t.Error("the job id alias outlived the queued command")
	}
}

// The restore cancel route (apps/api/src/routes/backup/restore.ts) sends an
// untargeted backup_stop, with no job id. It must reach a running Hyper-V
// restore both on a device with an agent.yaml backup manager and on a
// policy-managed one (no manager: the stop takes the nil-manager branch).
func TestExecuteCommand_UntargetedBackupStopStopsHypervRestore(t *testing.T) {
	for _, withManager := range []bool{true, false} {
		t.Run(fmt.Sprintf("agentYAMLManager=%v", withManager), func(t *testing.T) {
			mgr, provider, stagingBase := newBlockingRestoreManager(t, "hv-untargeted-stop")
			importDir := t.TempDir()
			fastHypervGuard(t)
			rec := stubHypervSeams(t, nil, constFree(100*gib), func() (string, error) { return importDir, nil }, nil)

			payload, err := json.Marshal(map[string]any{
				"snapshotId":   "hv-untargeted-stop",
				"vmName":       "Recovered VM",
				"restoreJobId": "restore-8",
			})
			if err != nil {
				t.Fatal(err)
			}
			c := newActiveCommandCanceller()
			restoreDone := startExecuteCommand(backupipc.BackupCommandRequest{CommandID: "cmd-8", CommandType: "hyperv_restore", Payload: payload}, mgr, c)
			select {
			case <-provider.started:
			case r := <-restoreDone:
				t.Fatalf("the restore returned before its download started: %+v", r)
			case <-time.After(5 * time.Second):
				t.Fatal("the download never started")
			}

			var stopMgr *backup.BackupManager
			if withManager {
				stopMgr = mgr
			}
			stop := executeCommand(backupipc.BackupCommandRequest{CommandID: "stop-3", CommandType: "backup_stop"}, stopMgr, nil, nil, c)

			if !stop.Success || stop.Stdout != `{"stopped":true}` {
				t.Fatalf("backup_stop = %+v, want stopped", stop)
			}
			r := awaitResult(t, restoreDone, 5*time.Second)
			if r.Success || !strings.HasPrefix(r.Stderr, "backup stopped:") {
				t.Fatalf("restore result = success %v, %q; want a 'backup stopped:' failure", r.Success, r.Stderr)
			}
			if rec.importCalls != 0 {
				t.Fatalf("Import-VM ran %d time(s) after the restore was stopped", rec.importCalls)
			}
			assertNoHypervStagingLeft(t, stagingBase)
		})
	}
}
